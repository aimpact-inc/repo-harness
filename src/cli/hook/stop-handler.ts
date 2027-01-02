/** Stop reports WorkerMeter advisories; it never grants publication permission. */
import { createHash } from 'crypto';
import { closeSync, fstatSync, openSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { HOST_ADAPTERS } from './host-adapter';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import type { HookHandlerContext, HookHandlerResult } from './handler-contract';
import { payloadString, payloadValue, type HookIdentity, type HookPayload } from './hook-input';
import { A12_NO_PR_MS } from '../../core/board/attention-constants';
import {
  workerMeterDirectory, workerMeterIdentity,
  type WorkerMeterIdentity,
} from '../../core/board/seats-dispatch/seat-reset';
import type { WorkerSeatId } from '../../core/board/seats-settings';

/** Byte size of a readable regular Worker transcript. */
function readTranscriptBytes(path: string): number {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    return stat.size;
  } finally {
    closeSync(fd);
  }
}

const MIB = 1024 * 1024;

/** WorkerMeter transcript watermark (16 MiB); workers do not reset. */
export const WORKER_METER_TRANSCRIPT_BYTES = 16 * MIB;

/** Single-authority WorkerMeter soft elapsed threshold (half of the A12 no-PR ceiling = 60 min). */
export const WORKER_METER_ELAPSED_MS = Math.floor(A12_NO_PR_MS / 2);

/** Single-authority WorkerMeter ceiling in minutes (derived from A12_NO_PR_MS = 120 min). */
export const WORKER_METER_CEILING_MIN = Math.floor(A12_NO_PR_MS / 60_000);

export interface StopHandlerDependencies {
  readonly now?: () => Date;
}

export interface StopHandlerInput {
  readonly repoRoot: string;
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
 * Stop reports worker meter notices.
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
  const now = opts.dependencies?.now?.() ?? new Date();
  const stopHookActive = payloadValue(opts.payload, 'stop_hook_active');
  if (stopHookActive === true || stopHookActive === 'true') {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  const { workerMeterDelivery } = HOST_ADAPTERS[opts.identity.host].capabilities;
  if (!workerMeterDelivery) return { exitCode: 0, stdout: '', stderr: '' };
  const deliverAtNextPrompt = workerMeterDelivery === 'next-prompt';
  const worker = workerMeterIdentity(env);
  if (worker !== null) {
    const meter = workerMeter(worker, opts.payload, env, now, deliverAtNextPrompt, opts.identity.host, opts.identity.sessionId);
    return renderNotices(meter.notices);
  }
  return renderNotices([]);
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

function workerMarkerScope(transcript: string, sessionId: string | null, startedAtMs: number | null): string | null {
  if (transcript !== '') return transcript;
  if (sessionId !== null && sessionId !== '') return `session:${sessionId}`;
  if (startedAtMs !== null) return `started:${startedAtMs}`;
  return null;
}

function readWorkerTranscriptBytes(
  transcript: string,
  sessionId: string | null,
  host: HookIdentity['host'],
  env: NodeJS.ProcessEnv,
): number | null {
  if (transcript === '') return null;
  try {
    return host === 'antigravity'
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
  return `[WorkerMeter] seat=${seat} elapsed_min=${elapsedMin} ceiling_min=${WORKER_METER_CEILING_MIN} transcript_mib=${transcriptMib} — prioritize verification and opening the PR, or report the blocker if blocked.`;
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
  deliverAtNextPrompt: boolean,
  host: HookIdentity['host'],
  identitySessionId: string | null,
): { readonly notices: readonly StopNotice[] } {
  try {
    const sessionId = payloadString(payload, 'session_id') || identitySessionId || null;
    const transcript = payloadString(payload, 'transcript_path');
    const rawElapsedMs = identity.startedAtMs === null ? null : now.getTime() - identity.startedAtMs;
    const elapsedMs = rawElapsedMs !== null && Number.isFinite(rawElapsedMs) && rawElapsedMs >= 0 ? rawElapsedMs : null;
    const transcriptBytes = readWorkerTranscriptBytes(transcript, sessionId, host, env);
    const elapsedTriggered = elapsedMs !== null && elapsedMs >= WORKER_METER_ELAPSED_MS;
    const bytesTriggered = transcriptBytes !== null && transcriptBytes >= WORKER_METER_TRANSCRIPT_BYTES;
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
      delivered_at: deliverAtNextPrompt ? null : now.toISOString(),
      pending_advisory: deliverAtNextPrompt ? advisory : null,
    };
    writeSoftWarnMarkerAt(directory, markerPath, record);
    return { notices: [{ content: advisory }] };
  } catch {
    return { notices: [] };
  }
}

function renderNotices(notices: readonly StopNotice[]): StopHandlerResult {
  const joined = (field: 'content' | 'systemMessage') => notices.map(notice => notice[field]).filter(Boolean).join('\n');
  const systemMessage = joined('systemMessage');
  return {
    exitCode: 0,
    stdout: joined('content'),
    stderr: notices.map(notice => notice.diagnostics ?? '').join(''),
    ...(systemMessage ? { systemMessage } : {}),
  };
}
