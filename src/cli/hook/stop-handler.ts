/** Stop publishes the evidence checkpoint and reports notices; it never grants publication permission. */
import { createHash } from 'crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { HOST_ADAPTERS } from './host-adapter';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import { collectProtectedPathNotice } from './protected-path-notice';
import { publishCheckpointFromLedger } from '../../effects/evidence/checkpoint-store';
import type { StateInputCollector } from '../../effects/loop/state-input-collector';
import type { HookHandlerContext, HookHandlerResult } from './handler-contract';
import { payloadString, payloadValue, type HookIdentity, type HookPayload } from './hook-input';
import { A12_NO_PR_MS } from '../../core/board/attention-constants';
import {
  isSeatResetRequestExpired, seatResetDirectory, seatResetIdentity, seatResetReason, workerMeterDirectory, workerMeterIdentity,
  seatResetTranscriptBytes, type InteractiveResetHost, type ResetSeat, type SeatResetIdentity, type WorkerMeterIdentity,
} from '../../core/board/seats-dispatch/seat-reset';
import type { WorkerSeatId } from '../../core/board/seats-settings';
import {
  readSeatSession, readTranscriptBytes, seatResetRequestState, writeSeatResetRequest,
  type SeatSessionRecord,
} from '../../effects/board/seats-dispatch/seat-reset';
import { hasLiveSeatResetClaimLock, readRequest } from '../../effects/board/seats-dispatch/seat-reset-store';

const MIB = 1024 * 1024;

/** Soft watermark for one non-blocking context-meter advisory: half the host reset bound (16 MiB, 2 MiB on Antigravity). */
export const seatResetSoftWarnBytes = (host: InteractiveResetHost): number => Math.floor(seatResetTranscriptBytes(host) / 2);
/** The WorkerMeter transcript watermark (16 MiB); worker seats do not reset. */
export const SEAT_RESET_SOFT_WARN_BYTES = seatResetSoftWarnBytes('claude');

/** Single-authority WorkerMeter soft elapsed threshold (half of the A12 no-PR ceiling = 60 min). */
export const WORKER_METER_ELAPSED_MS = Math.floor(A12_NO_PR_MS / 2);

/** Single-authority WorkerMeter ceiling in minutes (derived from A12_NO_PR_MS = 120 min). */
export const WORKER_METER_CEILING_MIN = Math.floor(A12_NO_PR_MS / 60_000);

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

/** True for an Antigravity subagent: its conversation has a parent or another root. */
export function isAntigravityChildConversation(payload: HookPayload, sessionId = payloadString(payload, 'session_id')): boolean {
  const root = payloadString(payload, 'root_conversation_id');
  return payloadString(payload, 'parent_conversation_id') !== '' || (root !== '' && root !== sessionId);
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
    if (isAntigravityChildConversation(opts.payload)) return { exitCode: 0, stdout: '', stderr: '' };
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
  if (seatResetIdentity(env) !== null) {
    const reset = seatReset(opts.payload, env, now, relaunch, opts.identity.host, opts.identity.sessionId);
    if ('block' in reset) return reset.block;
    return claudeNotices(repoRoot, env, reset.notices);
  }
  const worker = workerMeterIdentity(env);
  if (worker !== null) {
    const meter = workerMeter(worker, opts.payload, env, now, relaunch, opts.identity.sessionId);
    return claudeNotices(repoRoot, env, meter.notices);
  }
  return claudeNotices(repoRoot, env, []);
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
  readonly delivered_at: string | null;
  readonly pending_advisory: string | null;
}

const SOFT_WARN_PREFIX = 'soft-warn-';
const SOFT_WARN_SUFFIX = '.json';

function softWarnMarkerKey(transcript: string, sessionId: string | null): string {
  const input = sessionId ? `${transcript}\0${sessionId}` : transcript;
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function softWarnMarkerPath(directory: string, scope: string, sessionId: string | null): string {
  return `${directory}/${SOFT_WARN_PREFIX}${softWarnMarkerKey(scope, sessionId)}${SOFT_WARN_SUFFIX}`;
}

function isSafeSeatDirectory(directory: string): boolean {
  if (process.platform === 'win32') return true;
  try {
    return realpathSync(directory) === join(realpathSync('/tmp'), relative('/tmp', directory));
  } catch {
    return false;
  }
}

function parseSoftWarnMarker(path: string): SoftWarnMarker | null {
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
    delivered_at: deliveredAt = null,
    pending_advisory: pendingAdvisory = null,
  } = value as Record<string, unknown>;
  if (
    typeof transcriptPath !== 'string' || transcriptPath === ''
    || typeof warnedAt !== 'string' || !Number.isFinite(Date.parse(warnedAt))
    || (sessionStartedAt !== null && (typeof sessionStartedAt !== 'string' || !Number.isFinite(Date.parse(sessionStartedAt))))
    || (sessionId !== null && typeof sessionId !== 'string')
    || (deliveredAt !== null && (typeof deliveredAt !== 'string' || !Number.isFinite(Date.parse(deliveredAt))))
    || (pendingAdvisory !== null && typeof pendingAdvisory !== 'string')
  ) {
    return null;
  }
  return {
    transcript_path: transcriptPath,
    warned_at: warnedAt,
    session_started_at: sessionStartedAt,
    session_id: sessionId,
    delivered_at: deliveredAt,
    pending_advisory: pendingAdvisory,
  };
}

function readSoftWarnMarkerAt(directory: string, path: string): SoftWarnMarker | null {
  if (!isSafeSeatDirectory(directory)) return null;
  return parseSoftWarnMarker(path);
}

/** Match session.json only when it belongs to this Stop's own transcript and session. */
function matchingSegmentSession(
  identity: SeatResetIdentity,
  transcript: string,
  sessionId: string | null,
): SeatSessionRecord | null {
  const session = readSeatSession(identity);
  if (session === null || session.transcriptPath !== transcript) return null;
  if (sessionId !== null && sessionId !== '' && session.sessionId !== null && session.sessionId !== '' && session.sessionId !== sessionId) {
    return null;
  }
  return session;
}

function isMarkerActiveForSegment(
  identity: SeatResetIdentity,
  marker: SoftWarnMarker,
  transcript: string,
  sessionId: string | null,
): boolean {
  if (marker.transcript_path !== transcript) return false;
  if (sessionId !== null && sessionId !== '' && marker.session_id !== null && marker.session_id !== '' && marker.session_id !== sessionId) {
    return false;
  }
  const session = matchingSegmentSession(identity, transcript, sessionId);
  if (session !== null) {
    const reference = marker.session_started_at ?? marker.warned_at;
    if (Date.parse(session.startedAt) > Date.parse(reference)) return false;
  }
  return true;
}

/** True when the soft-watermark advisory was already recorded in the active segment for this transcript and session. */
function softWarnRecordedForSegment(identity: SeatResetIdentity, transcript: string, sessionId: string | null): boolean {
  const directory = seatResetDirectory(identity);
  const marker = readSoftWarnMarkerAt(directory, softWarnMarkerPath(directory, transcript, sessionId));
  return marker !== null && isMarkerActiveForSegment(identity, marker, transcript, sessionId);
}

function validWorkerStartedAtMs(startedAtMs: number | null): number | null {
  if (startedAtMs === null) return null;
  return Number.isFinite(new Date(startedAtMs).getTime()) ? startedAtMs : null;
}

function isWorkerMarkerActiveForSegment(
  identity: WorkerMeterIdentity,
  marker: SoftWarnMarker,
  scope: string,
  sessionId: string | null,
): boolean {
  if (marker.transcript_path !== scope) return false;
  if (sessionId !== null && sessionId !== '' && marker.session_id !== null && marker.session_id !== '' && marker.session_id !== sessionId) {
    return false;
  }
  const startedAtMs = validWorkerStartedAtMs(identity.startedAtMs);
  if (startedAtMs !== null) {
    const reference = marker.session_started_at ?? marker.warned_at;
    if (startedAtMs > Date.parse(reference)) return false;
  }
  return true;
}

function writeSoftWarnMarkerAt(directory: string, path: string, record: SoftWarnMarker): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isSafeSeatDirectory(directory)) {
    throw new Error('The seat reset directory has a symbolic link.');
  }
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() === false) {
    throw new Error('The seat soft-warn marker path is not a regular file.');
  }
  const temporaryDirectory = mkdtempSync(join(directory, '.soft-warn-'));
  const temporary = join(temporaryDirectory, 'soft-warn.json');
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function recordSoftWarnMarker(
  identity: SeatResetIdentity,
  transcript: string,
  sessionId: string | null,
  now: Date,
  options: { readonly pendingAdvisory: string | null },
): void {
  const session = matchingSegmentSession(identity, transcript, sessionId);
  const directory = seatResetDirectory(identity);
  const path = softWarnMarkerPath(directory, transcript, sessionId);
  const record: SoftWarnMarker = {
    transcript_path: transcript,
    warned_at: now.toISOString(),
    session_started_at: session?.startedAt ?? null,
    session_id: sessionId || null,
    delivered_at: options.pendingAdvisory === null ? now.toISOString() : null,
    pending_advisory: options.pendingAdvisory,
  };
  writeSoftWarnMarkerAt(directory, path, record);
}

function findPendingAntigravityMarkerInDirectory(
  directory: string,
  directScope: string,
  sessionId: string | null,
  isActive: (marker: SoftWarnMarker, scope: string) => boolean,
): { readonly path: string; readonly marker: SoftWarnMarker } | null {
  if (!isSafeSeatDirectory(directory)) return null;
  if (directScope !== '') {
    const directPath = softWarnMarkerPath(directory, directScope, sessionId);
    const direct = parseSoftWarnMarker(directPath);
    if (
      direct !== null
      && direct.delivered_at === null
      && direct.pending_advisory !== null
      && isActive(direct, directScope)
    ) {
      return { path: directPath, marker: direct };
    }
  }
  if (!sessionId) return null;
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return null;
  }
  for (const name of entries.sort()) {
    if (!name.startsWith(SOFT_WARN_PREFIX) || !name.endsWith(SOFT_WARN_SUFFIX)) continue;
    const candidatePath = `${directory}/${name}`;
    const marker = parseSoftWarnMarker(candidatePath);
    if (
      marker !== null
      && marker.session_id === sessionId
      && marker.delivered_at === null
      && marker.pending_advisory !== null
      && isActive(marker, marker.transcript_path)
    ) {
      return { path: candidatePath, marker };
    }
  }
  return null;
}

/**
 * Antigravity Stop protocol does not inject non-blocking context, so Stop queues one pending
 * soft-watermark advisory per segment and PreInvocation (UserPromptSubmit.inbox) delivers and
 * marks it delivered once. All other hosts return immediately without touching disk.
 */
export function consumeAntigravitySoftWarnAdvisory(
  context: Pick<HookHandlerContext, 'identity' | 'payload' | 'env' | 'now'>,
): HookHandlerResult {
  if (context.identity.host !== 'antigravity') return { exitCode: 0 };
  const sessionId = payloadString(context.payload, 'session_id') || context.identity.sessionId || null;
  if (isAntigravityChildConversation(context.payload, sessionId ?? '')) return { exitCode: 0 };
  try {
    const transcript = payloadString(context.payload, 'transcript_path');
    const resetIdentity = seatResetIdentity(context.env);
    if (resetIdentity !== null) {
      const directory = seatResetDirectory(resetIdentity);
      const found = findPendingAntigravityMarkerInDirectory(
        directory,
        transcript,
        sessionId,
        (marker, scope) => isMarkerActiveForSegment(resetIdentity, marker, scope, sessionId),
      );
      if (found === null) return { exitCode: 0 };
      const { state } = seatResetRequestState(resetIdentity, found.marker.transcript_path);
      if (state !== 'closed') return { exitCode: 0 };
      const advisory = found.marker.pending_advisory!;
      writeSoftWarnMarkerAt(directory, found.path, {
        ...found.marker,
        delivered_at: context.now.toISOString(),
        pending_advisory: null,
      });
      return { exitCode: 0, additionalContext: advisory };
    }
    const workerIdentity = workerMeterIdentity(context.env);
    if (workerIdentity === null) return { exitCode: 0 };
    const directory = workerMeterDirectory(workerIdentity.seat, workerIdentity.repository);
    const directScope = transcript !== ''
      ? transcript
      : (!sessionId && workerIdentity.startedAtMs !== null ? `started:${workerIdentity.startedAtMs}` : '');
    const found = findPendingAntigravityMarkerInDirectory(
      directory,
      directScope,
      sessionId,
      (marker, scope) => isWorkerMarkerActiveForSegment(workerIdentity, marker, scope, sessionId),
    );
    if (found === null) return { exitCode: 0 };
    const advisory = found.marker.pending_advisory!;
    writeSoftWarnMarkerAt(directory, found.path, {
      ...found.marker,
      delivered_at: context.now.toISOString(),
      pending_advisory: null,
    });
    return { exitCode: 0, additionalContext: advisory };
  } catch {
    // Advisory delivery on PreInvocation must never block a turn.
    return { exitCode: 0 };
  }
}

function formatContextMeterAdvisory(seat: ResetSeat, transcriptBytes: number, host: InteractiveResetHost): string {
  const hardResetMib = seatResetTranscriptBytes(host) / MIB;
  const before = host === 'antigravity' ? 'Antigravity compacts it into a lossy summary' : 'prefix cache expires';
  const roundedMib = Number((transcriptBytes / MIB).toFixed(1));
  const transcriptMib = (roundedMib >= hardResetMib ? hardResetMib - 0.1 : roundedMib).toFixed(1);
  return `[ContextMeter] seat=${seat} transcript_mib=${transcriptMib} hard_reset_mib=${hardResetMib.toFixed(1)} — consider a clean handoff reset at the next wave boundary before ${before}.`;
}

function workerMarkerScope(transcript: string, sessionId: string | null, startedAtMs: number | null): string | null {
  if (transcript !== '') return transcript;
  if (sessionId !== null && sessionId !== '') return `session:${sessionId}`;
  if (startedAtMs !== null) return `started:${startedAtMs}`;
  return null;
}

function readWorkerTranscriptBytes(
  transcript: string,
  sessionId: string | null,
  relaunch: boolean,
  env: NodeJS.ProcessEnv,
): number | null {
  if (transcript === '') return null;
  try {
    return relaunch
      ? readAntigravityTranscriptBytes(sessionId ?? '', transcript, env)
      : readTranscriptBytes(transcript);
  } catch {
    return null;
  }
}

function formatWorkerMeterAdvisory(
  seat: WorkerSeatId,
  elapsedMs: number | null,
  transcriptBytes: number | null,
): string {
  const elapsedMin = elapsedMs === null ? 'unknown' : String(Math.floor(elapsedMs / 60_000));
  const transcriptMib = transcriptBytes === null ? 'unknown' : (transcriptBytes / MIB).toFixed(1);
  return `[WorkerMeter] seat=${seat} elapsed_min=${elapsedMin} ceiling_min=${WORKER_METER_CEILING_MIN} transcript_mib=${transcriptMib} — prioritize verification and opening the PR, or post a clean handoff status if blocked.`;
}

/**
 * One-shot non-blocking WorkerMeter advisory on Stop when a worker seat crosses half the A12
 * elapsed ceiling (60 min) or the 16 MiB soft transcript watermark. Never returns exitCode 2
 * and never writes request.json. Any fs/parse error degrades silently to exitCode 0.
 */
function workerMeter(
  identity: WorkerMeterIdentity,
  payload: HookPayload,
  env: NodeJS.ProcessEnv,
  now: Date,
  relaunch: boolean,
  identitySessionId: string | null,
): { readonly notices: readonly StopNotice[] } {
  try {
    const sessionId = payloadString(payload, 'session_id') || identitySessionId || null;
    const transcript = payloadString(payload, 'transcript_path');
    const rawElapsedMs = identity.startedAtMs === null ? null : now.getTime() - identity.startedAtMs;
    const elapsedMs = rawElapsedMs !== null && Number.isFinite(rawElapsedMs) && rawElapsedMs >= 0 ? rawElapsedMs : null;
    const transcriptBytes = readWorkerTranscriptBytes(transcript, sessionId, relaunch, env);
    const elapsedTriggered = elapsedMs !== null && elapsedMs >= WORKER_METER_ELAPSED_MS;
    const bytesTriggered = transcriptBytes !== null && transcriptBytes >= SEAT_RESET_SOFT_WARN_BYTES;
    if (!elapsedTriggered && !bytesTriggered) return { notices: [] };
    const scope = workerMarkerScope(transcript, sessionId, identity.startedAtMs);
    if (scope === null) return { notices: [] };
    const directory = workerMeterDirectory(identity.seat, identity.repository);
    const markerPath = softWarnMarkerPath(directory, scope, sessionId);
    const existing = readSoftWarnMarkerAt(directory, markerPath);
    if (existing !== null && isWorkerMarkerActiveForSegment(identity, existing, scope, sessionId)) {
      return { notices: [] };
    }
    const advisory = formatWorkerMeterAdvisory(identity.seat, elapsedMs, transcriptBytes);
    const startedAtMs = validWorkerStartedAtMs(identity.startedAtMs);
    const record: SoftWarnMarker = {
      transcript_path: scope,
      warned_at: now.toISOString(),
      session_started_at: startedAtMs === null ? null : new Date(startedAtMs).toISOString(),
      session_id: sessionId || null,
      delivered_at: relaunch ? null : now.toISOString(),
      pending_advisory: relaunch ? advisory : null,
    };
    writeSoftWarnMarkerAt(directory, markerPath, record);
    return { notices: [{ content: advisory }] };
  } catch {
    return { notices: [] };
  }
}

/** True when the open request is past its lifetime and no live run holds it. A held restart can outlive its request. */
function isOpenRequestExpired(identity: SeatResetIdentity, now: Date): boolean {
  const request = readRequest(identity);
  return request !== null && isSeatResetRequestExpired(Date.parse(request.requestedAt), now.getTime())
    && !hasLiveSeatResetClaimLock(identity, request.requestedAt);
}

/**
 * At the host size bound, the orchestrator only records a restart request and its turn ends. A program outside the
 * hook restarts it. The advisor records a request and gets the peer handoff steps.
 * From half the bound up to the bound, it emits one non-blocking ContextMeter advisory per session segment without
 * writing request.json. Claude and Pi deliver at Stop; Antigravity queues a pending advisory at Stop and
 * delivers it on the next foreground PreInvocation. An Antigravity advisor repeats an open hard-reset request once
 * per user turn until the peer releases it or the seat starts a new segment.
 */
function seatReset(
  payload: HookPayload,
  env: NodeJS.ProcessEnv,
  now: Date,
  relaunch: boolean,
  host: HookIdentity['host'],
  identitySessionId: string | null,
): { readonly block: StopHandlerResult } | { readonly notices: readonly StopNotice[] } {
  const resetHost = host === 'codex' ? 'claude' : host;
  try {
    const identity = seatResetIdentity(env);
    const transcript = payloadString(payload, 'transcript_path');
    if (identity === null || transcript === '') return { notices: [] };
    const { state } = seatResetRequestState(identity, transcript);
    const recordOnly = identity.seat === 'orchestrator';
    const repeat = recordOnly ? state === 'open' && isOpenRequestExpired(identity, now) : relaunch;
    if (state === 'released' || (state === 'open' && !repeat)) return { notices: [] };
    const sessionId = payloadString(payload, 'session_id') || identitySessionId || null;
    const bytes = relaunch
      ? readAntigravityTranscriptBytes(sessionId ?? '', transcript, env)
      : readTranscriptBytes(transcript);
    if (bytes === null) return { notices: [] };
    if (bytes >= seatResetTranscriptBytes(resetHost)) {
      if (state === 'closed' || recordOnly) writeSeatResetRequest(identity, now, { transcriptPath: transcript, transcriptBytes: bytes, action: 'reset', host: resetHost });
      if (recordOnly) return { notices: [] };
      const message = seatResetReason(identity, bytes, resetHost);
      return { block: { exitCode: 2, stdout: '', stderr: `${message}\n` } };
    }
    if (bytes >= seatResetSoftWarnBytes(resetHost) && state === 'closed') {
      if (softWarnRecordedForSegment(identity, transcript, sessionId)) return { notices: [] };
      const advisory = formatContextMeterAdvisory(identity.seat, bytes, resetHost);
      recordSoftWarnMarker(identity, transcript, sessionId, now, {
        pendingAdvisory: relaunch ? advisory : null,
      });
      return { notices: [{ content: advisory }] };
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
