import { readFileSync, realpathSync } from 'fs';
import { Worker } from 'node:worker_threads';
import { basename } from 'path';
import type { BoardHostPortsV1 } from '../../core/board/board-contract';
import { hcGet, HerdrCoreError, type HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import { hcStatusClass } from '../../core/board/seats-dispatch/desk';
import { isReviewSeat, type SeatId } from '../../core/board/seats-settings';
import { repoHarnessHome } from '../repo-harness-home';
import { agyEnvironment } from '../board/seats-catalog';
import { osAccountHome } from '../runtime/os-account-home';
import { isJsonlReviewLaunch, parseReviewPacket, parseReviewWriterFamily, type ReviewPacketBinding } from '../../core/board/acceptance-gate/review';
import { errorMessage } from '../../core/evidence/error-message';
import type { ModelRelation } from '../../core/review/acceptance-receipt';
import { modelFamily } from '../../core/review/model-family';
import { parseSessionLog, type SessionLog, type SessionLogHost, type SessionLogTurn } from '../../core/review/session-log';
import type { CosignReceiptV1 } from '../../core/review/cosign';
import { hasCosignRequest } from '../../core/review/cosign-packet';
import type { ReviewPublishReceipt, ReviewRecordSeat } from '../../core/review/review-publish';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { readRecordedInstallProfile } from '../host-config/install-state';
import { replayCosign, type CosignReplayInput } from './cosign-collect';
import { readCosignLaunch } from './cosign-store';
import {
  parseReceipt, publishReceipt, readPrHeadSha, ReviewPublishError, type ReviewPublishInput, type ReviewPublishResult,
} from './review-publish';
import { createGhRunner, ghJson, prHead } from './review-publish-gh';
import type { ReceiptJob, ReceiptReply } from './review-collect-thread';
import { seatSessionFiles } from './seat-session-evidence';

const MARKER = 'RECEIPT-JSON';
const RECEIPT_KIND = 'repo-harness-review-publish-receipt';

interface AgyReviewSession {
  readonly sessionId: string;
  readonly transcriptPath: string;
}

/** Native session access supplied by the CLI and watcher composition roots. */
export interface AgyReviewSource {
  readonly promptOption: string;
  isLaunchId(value: string): boolean;
  readSession(launchId: string, env: NodeJS.ProcessEnv): AgyReviewSession;
  withTranscript<T>(sessionId: string, transcriptPath: string, env: NodeJS.ProcessEnv, read: (fd: number, bytes: number) => T): T | null;
}

export interface ReviewCollectInput extends Omit<ReviewPublishInput, 'seat'> {
  /** The review seat's `hc` terminal address. */
  readonly seat: string;
}

/** What `collect` did with the review seat after the record published. It never turns a published record into a failure. */
export type ReviewSeatCloseV1 =
  | { readonly outcome: 'closed' }
  /** `watch_stopped`, `not_review_seat`, `other_pr`, `caller_terminal`, `seat_not_done`, `launch_unbound`, `foreground_unbound`, or the hc reason of a read or close that failed. */
  | { readonly outcome: 'kept'; readonly reason: string };

/** The model named by the seat session log for the collected review turn, and how it relates to the receipt's self-report. */
export interface ReviewerModelEvidence {
  readonly source: 'session_log';
  /** Model named for the review turn in the session log; null when the log names none or more than one. */
  readonly actual_model: string | null;
  /** Model the reviewer named in its RECEIPT-JSON block; null when it named none. */
  readonly reported_model: string | null;
  /** True when the log model differs from the reviewer-reported name; the receipt uses the log model. */
  readonly differs: boolean;
  /** Present when differs is true, so the output names both values and says the log won. */
  readonly notice: string | null;
  /** Relation of the writer family in the launch packet to the log model; the receipt uses it. */
  readonly model_relation: ModelRelation;
  /** Relation the reviewer named in its RECEIPT-JSON block. */
  readonly reported_relation: ModelRelation;
}

export type ReviewCollectResult = ReviewPublishResult & {
  readonly seat_close: ReviewSeatCloseV1;
  readonly reviewer_model: ReviewerModelEvidence;
};

export interface SeatReceipt {
  readonly terminal: HcTerminal;
  readonly seat: string;
  readonly reviewSeat: ReviewRecordSeat;
  readonly receipt: ReviewPublishReceipt;
  /** The install profile that validated `receipt`; publish uses the same one. */
  readonly profile: InstallProfile;
  readonly reviewer_model: ReviewerModelEvidence;
}

/** The caller rebuilds these values from live state. A stored or supplied cosign receipt is not an input. */
export type CombinedCosignInput = Omit<CosignReplayInput, 'env'>;

/** Two independent results of one session. A `REJECTED` cosign changes no review verdict. */
export interface CombinedReviewCollectResult {
  readonly cosign: CosignReceiptV1;
  readonly review: ReviewCollectResult;
}

interface CollectPacket extends ReviewPacketBinding {
  readonly writer_family: string | null;
}

function packetFor(text: string, pr: number, seat: string): CollectPacket | null {
  const packet = parseReviewPacket(text);
  return packet?.pr === pr && packet.seat === seat ? { ...packet, writer_family: parseReviewWriterFamily(text) } : null;
}

/**
 * Close a done review seat of this pull request after publication (#3190), using board closeout.
 * Launches for different heads can share a worktree and labels. The packet in the launch argv
 * must name this seat, this pull request and the head of the published receipt.
 * The login shell stays when the reviewer exits, and a person can start another program in it. The labels and the
 * launch argv then stay the same, so the foreground must also be the process that the launch recorded (#4440).
 */
function closeReviewSeat(address: string, seat: string, pr: number, head: string, closeTerminal: BoardHostPortsV1['closeTerminal']): ReviewSeatCloseV1 {
  if (!isReviewSeat(seat as SeatId)) return { outcome: 'kept', reason: 'not_review_seat' };
  let terminal: HcTerminal;
  // The publication took some seconds, so the terminal of the receipt read can be out of date.
  try { terminal = hcGet(address); } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    return { outcome: 'kept', reason: error.reason };
  }
  if (terminal.labels[RH_LABEL.pr] !== String(pr)) return { outcome: 'kept', reason: 'other_pr' };
  if (terminal.address === process.env.HC_TERMINAL_ID) return { outcome: 'kept', reason: 'caller_terminal' };
  const status = hcStatusClass(terminal.status?.state ?? null);
  if (status !== 'done' && status !== 'idle') return { outcome: 'kept', reason: 'seat_not_done' };
  if (!terminal.argv?.some(text => packetFor(text, pr, seat)?.head_sha === head)) return { outcome: 'kept', reason: 'launch_unbound' };
  if (terminal.foreground === null || String(terminal.foreground.pid) !== terminal.labels[RH_LABEL.agentPid]) return { outcome: 'kept', reason: 'foreground_unbound' };
  const closed = closeTerminal(terminal.address);
  return closed.status === 'closed' ? { outcome: 'closed' } : { outcome: 'kept', reason: closed.reason };
}

const invalid = (message: string) => new ReviewPublishError('review_receipt_invalid', message, 2);
const cosignFirst = (message: string) => new ReviewPublishError('review_publish_conflict', message + '; nothing was posted', 2);

interface AssistantSegment {
  readonly text: string;
  readonly turn: SessionLogTurn;
}

function oneModel(models: ReadonlySet<string>): string | null {
  return models.size === 1 ? [...models][0]! : null;
}

function readSession(host: SessionLogHost, path: string, launch: string, pr: number, seat: string): {
  readonly packet: CollectPacket | null;
  readonly assistant: readonly AssistantSegment[];
} | null {
  const log = parseSessionLog(host, readFileSync(path, 'utf8'));
  const turnById = new Map(log.turns.map(turn => [turn.id, turn]));
  let bound = false;
  let packet: CollectPacket | null = null;
  const assistant: AssistantSegment[] = [];
  for (const entry of log.entries) {
    if (entry.kind !== 'message') continue;
    if (entry.role === 'user' && packet === null) {
      // Manual seats can receive the review packet in a later turn of the bound session.
      const text = entry.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('\n');
      bound ||= text.includes(launch);
      if (bound) packet = packetFor(text, pr, seat);
    } else if (packet !== null && entry.role === 'assistant') {
      const turn = turnById.get(entry.turn);
      if (turn === undefined) continue;
      for (const part of entry.parts) if (part.kind === 'text') assistant.push({ text: part.text, turn });
    }
  }
  return bound ? { packet, assistant } : null;
}

/** The JSON value that starts right after a marker (past an optional code fence); the decoder, not a fence regex, finds where it ends. */
function decodeAfterMarker(text: string, markerEnd: number): unknown {
  const rest = text.slice(markerEnd).replace(/^:?\s*(```[a-z]*)?\s*/, '');
  if (!rest.startsWith('{') && !rest.startsWith('[')) return undefined;
  for (let end = 0; end < rest.length; end++) {
    if (rest[end] !== '}' && rest[end] !== ']') continue;
    try { return JSON.parse(rest.slice(0, end + 1)); } catch { /* the value ends later */ }
  }
  return undefined;
}

/** The last value after any marker that decodes to a receipt object, with the review turn that produced it. */
function lastReceiptValue(segments: readonly AssistantSegment[]): { readonly value: unknown; readonly models: ReadonlySet<string> } {
  let marked = false;
  let found: { readonly value: unknown; readonly models: ReadonlySet<string> } | undefined;
  for (const segment of segments) {
    for (let at = segment.text.indexOf(MARKER); at >= 0; at = segment.text.indexOf(MARKER, at + MARKER.length)) {
      marked = true;
      const value = decodeAfterMarker(segment.text, at + MARKER.length);
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && (value as { kind?: unknown }).kind === RECEIPT_KIND) {
        found = { value, models: new Set(segment.turn.models) };
      }
    }
  }
  if (!marked) throw invalid('the seat session has no ' + MARKER + ' block');
  if (found === undefined) throw invalid('no ' + MARKER + ' block decodes to a ' + RECEIPT_KIND + ' object');
  return found;
}

function modelNotice(actual: string | null, reported: string | null): string {
  const logName = actual === null ? 'no single model for the review turn' : JSON.stringify(actual);
  const reportedName = reported === null ? 'no model' : JSON.stringify(reported);
  return `the reviewer reported ${reportedName}, but the session log names ${logName}; the log wins and the receipt records ${actual === null ? 'null' : JSON.stringify(actual)}`;
}

/** Either side unknown gives `unknown`, which never counts as a different-family review. */
function observedRelation(writerFamily: string | null, observed: string | null): ModelRelation {
  const reviewerFamily = observed === null ? null : modelFamily(observed);
  if (writerFamily === null || reviewerFamily === null) return 'unknown';
  return writerFamily === reviewerFamily ? 'same-family' : 'different-family';
}

/** Put the session log's model, and its relation to the writer, into the receipt in place of the reviewer's self-report. */
function withObservedModel(receipt: ReviewPublishReceipt, observed: string | null, writerFamily: string | null): {
  readonly receipt: ReviewPublishReceipt;
  readonly reviewer_model: ReviewerModelEvidence;
} {
  const reported = receipt.reviewer.actual_model;
  const differs = reported !== observed;
  const model_relation = observedRelation(writerFamily, observed);
  return {
    receipt: Object.freeze({ ...receipt, model_relation, reviewer: Object.freeze({ ...receipt.reviewer, actual_model: observed }) }),
    reviewer_model: Object.freeze({
      source: 'session_log',
      actual_model: observed,
      reported_model: reported,
      differs,
      notice: differs ? modelNotice(observed, reported) : null,
      model_relation,
      reported_relation: receipt.model_relation,
    }),
  };
}

/** A user turn, model error or planner tool call supersedes visible planner text. */
function agyReply(log: SessionLog): { readonly reply: string; readonly models: ReadonlySet<string> } {
  let reply = '';
  for (const entry of log.entries) {
    if (entry.kind === 'unknown') {
      if (entry.hostKind === 'invalid_json') reply = '';
      continue;
    }
    if (entry.role === 'user' || entry.role === 'system') {
      reply = '';
    } else if (entry.role === 'assistant') {
      const callsTools = entry.parts.some(part => part.kind === 'tool_call' || part.kind === 'code_change');
      reply = callsTools ? '' : entry.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('');
    }
  }
  return { reply, models: new Set(log.turns.at(-1)?.models ?? []) };
}

/** The native reply ends with one explicit receipt block. A later block supersedes any earlier one. */
function parseAgyReceipt(reply: string, profile: InstallProfile): ReviewPublishReceipt {
  const blocks = reply.split(/^[ \t]*RECEIPT-JSON[ \t]*:?[ \t]*\r?$/mu);
  if (blocks.length === 1) throw invalid('the agy session has no RECEIPT-JSON block');
  const final = blocks.at(-1)!.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/iu.exec(final);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? final);
  } catch {
    throw invalid('the final RECEIPT-JSON block does not decode as JSON');
  }
  return parseReceipt(value, profile);
}

function agyLaunchBinding(terminal: HcTerminal, pr: number, source: AgyReviewSource): CollectPacket & { launchId: string } {
  const binding = terminal.labels[RH_LABEL.agyReview] ?? '';
  const separator = binding.indexOf(' ');
  const launchId = binding.slice(0, separator);
  const packet = packetFor(binding.slice(separator + 1), pr, terminal.labels[RH_LABEL.seat] ?? '');
  if (separator < 0 || !source.isLaunchId(launchId) || packet === null
    || terminal.labels[RH_LABEL.pr] !== String(pr)) {
    throw invalid('the terminal has no complete agy review launch packet for this PR');
  }
  return { ...packet, launchId };
}

function agyPrHead(input: Omit<ReviewPublishInput, 'seat'>, repository: string | undefined): string {
  const run = input.ghRunner ?? createGhRunner(input.repoRoot, input.ghBin);
  let target;
  let repositoryId: unknown;
  try {
    target = prHead(run, input.prNumber);
    repositoryId = ghJson(run, ['api', `repos/${target.slug}`]).id;
  } catch (error) {
    throw new ReviewPublishError('review_publish_provider_unavailable', errorMessage(error), 1);
  }
  if (!Number.isSafeInteger(repositoryId) || String(repositoryId) !== repository) throw invalid('the agy launch belongs to a different repository');
  return target.headSha.toLowerCase();
}

function agyReceipt(input: ReviewCollectInput, terminal: HcTerminal, home: string, watcher: boolean, source: AgyReviewSource, profile: InstallProfile): {
  readonly receipt: ReviewPublishReceipt;
  readonly reviewer_model: ReviewerModelEvidence;
} {
  const launch = agyLaunchBinding(terminal, input.prNumber, source);
  const head = watcher ? launch.head_sha : agyPrHead(input, terminal.labels[RH_LABEL.repository]);
  if (launch.head_sha !== head) {
    throw new ReviewPublishError('review_subject_stale', `the agy launch packet is for ${launch.head_sha}, but the PR head is ${head}; nothing was posted`, 2);
  }
  const env = { HOME: home };
  let session: AgyReviewSession;
  try { session = source.readSession(launch.launchId, env); } catch (error) { throw invalid(errorMessage(error)); }
  const { sessionId, transcriptPath } = session;
  const name = basename(transcriptPath);
  if (name !== 'transcript.jsonl' && name !== 'transcript_full.jsonl') throw invalid('the recorded agy path must name a native transcript');
  let parsed: { readonly reply: string; readonly models: ReadonlySet<string> } | null;
  try {
    parsed = source.withTranscript(sessionId, transcriptPath, env, fd => agyReply(parseSessionLog('agy', readFileSync(fd, 'utf8'))));
  } catch { throw invalid('the recorded agy transcript is unreadable'); }
  if (parsed === null) throw invalid('the recorded agy transcript is outside the conversation logs or is not a regular transcript');
  const receipt = parseAgyReceipt(parsed.reply, profile);
  if (receipt.reviewer.harness !== 'agy') throw invalid('the agy review receipt must name reviewer.harness agy');
  if (receipt.subject_sha !== head) throw invalid(`the receipt names ${receipt.subject_sha}, not the packet head ${head}`);
  if (receipt.round !== launch.round) throw invalid(`receipt round ${receipt.round} differs from packet round ${launch.round}`);
  if (receipt.risk_tier !== launch.tier) throw invalid(`receipt tier ${receipt.risk_tier} differs from packet tier ${launch.tier}`);
  return withObservedModel(receipt, oneModel(parsed.models), launch.writer_family);
}

function watcherSeatTerminal(address: string, pr: number, repositoryId: number): HcTerminal {
  let terminal: HcTerminal;
  try { terminal = hcGet(address); } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    throw invalid(error.message);
  }
  const status = hcStatusClass(terminal.status?.state ?? null);
  if (terminal.labels[RH_LABEL.repository] !== String(repositoryId) || terminal.labels[RH_LABEL.pr] !== String(pr)
    || terminal.state !== 'live' || (status !== 'done' && status !== 'idle')) {
    throw invalid('the terminal is not a finished review seat of this repository and PR');
  }
  return terminal;
}

/**
 * Bind the session to the terminal's launch and parse its receipt without posting.
 * The watcher uses the local launch head. Publication still checks the live PR head.
 */
export function readSeatReceipt(input: ReviewCollectInput, agy: AgyReviewSource, watcherRepositoryId?: number): SeatReceipt {
  const terminal = watcherRepositoryId === undefined ? hcGet(input.seat) : watcherSeatTerminal(input.seat, input.prNumber, watcherRepositoryId);
  if (terminal.labels[RH_LABEL.cosign] === undefined && hasCosignRequest(terminal.argv?.at(-1) ?? '')) {
    throw cosignFirst(`terminal ${input.seat} also decides a cosign; run its explicit cosign collection, which records the cosign before the review publishes`);
  }
  return readTerminalReceipt(input, terminal, agy, watcherRepositoryId);
}

function readTerminalReceipt(input: ReviewCollectInput, terminal: HcTerminal, agy: AgyReviewSource, watcherRepositoryId?: number): SeatReceipt {
  if (terminal.labels[RH_LABEL.cosign] !== undefined) throw invalid('terminal ' + input.seat + ' holds a standalone cosign, not a review');
  const cwd = terminal.cwd;
  if (cwd == null) throw invalid('terminal ' + input.seat + ' reports no working directory');
  const seat = terminal.labels[RH_LABEL.seat];
  if (seat === undefined) throw invalid('terminal ' + input.seat + ' carries no ' + RH_LABEL.seat + ' label; launch the seat with `rh seats argv <seat> --repository-id <id> --pr <n>`');
  if (!isReviewSeat(seat as SeatId)) throw invalid('terminal ' + input.seat + ' carries non-review seat ' + seat);
  let realCwd: string;
  try { realCwd = realpathSync(cwd); } catch (error) { throw invalid('the seat working directory is unreadable: ' + errorMessage(error)); }
  const home = osAccountHome();
  const foreground = terminal.foreground;
  const nativeAgy = terminal.labels[RH_LABEL.agyReview] !== undefined
    || foreground?.name === 'agy' || foreground?.argv.includes(agy.promptOption);
  const profile = readRecordedInstallProfile(input.env);
  const collected = nativeAgy
    ? agyReceipt(input, terminal, home, watcherRepositoryId !== undefined, agy, profile)
    : jsonlReceipt(terminal, input.prNumber, seat, realCwd, home, profile,
      watcherRepositoryId === undefined ? () => readPrHeadSha(input) : undefined);
  const reviewSeat: ReviewRecordSeat = seat === 'reviewer' ? 'reviewer' : 'gatekeeper';
  return { terminal, seat, reviewSeat, ...collected, profile };
}

function jsonlReceipt(terminal: HcTerminal, pr: number, seat: string, realCwd: string, home: string, profile: InstallProfile, readHead?: () => string): {
  readonly receipt: ReviewPublishReceipt;
  readonly reviewer_model: ReviewerModelEvidence;
} {
  const launch = terminal.argv?.at(-1);
  if (launch === undefined || !isJsonlReviewLaunch(launch)) throw invalid('the terminal has no launch prompt for this review seat and PR');
  const liveHead = readHead?.();
  const launchPacket = packetFor(launch, pr, seat);
  if (launchPacket !== null) requirePacketHead(launchPacket, liveHead);
  const { files, piDirectory, claudeDirectory } = seatSessionFiles(home, realCwd);
  const bound = files.flatMap(({ host, path }) => {
    const session = readSession(host, path, launch, pr, seat);
    return session === null ? [] : [session];
  });
  const [session] = bound;
  if (session === undefined) {
    throw invalid('the seat session record is missing: no session in ' + piDirectory + ', in ' + claudeDirectory + ' or in a Codex rollout of ' + realCwd + ' holds the launch prompt of terminal ' + terminal.address);
  }
  if (bound.length > 1) throw invalid(`${bound.length} sessions hold the launch prompt of terminal ${terminal.address}`);
  if (session.packet === null) throw invalid('the seat session has no review packet for this seat and PR');
  requirePacketHead(session.packet, liveHead);
  const found = lastReceiptValue(session.assistant);
  const receipt = parseReceipt(found.value, profile);
  const head = session.packet.head_sha;
  if (receipt.reviewer.harness === 'agy') throw invalid('an agy review receipt requires an agy review launch');
  if (receipt.subject_sha !== head) throw invalid('the receipt names ' + receipt.subject_sha + ', not the packet head ' + head);
  return withObservedModel(receipt, oneModel(found.models), session.packet.writer_family);
}

function requirePacketHead(packet: ReviewPacketBinding, liveHead: string | undefined): void {
  if (liveHead !== undefined && packet.head_sha !== liveHead) {
    throw new ReviewPublishError('review_subject_stale', `the review packet is for ${packet.head_sha}, but the PR head is ${liveHead}; nothing was posted`, 2);
  }
}

function finishCollection(published: ReviewPublishResult, read: SeatReceipt, closeTerminal: BoardHostPortsV1['closeTerminal'], signal?: AbortSignal): ReviewCollectResult {
  const seat_close: ReviewSeatCloseV1 = signal?.aborted
    ? { outcome: 'kept', reason: 'watch_stopped' }
    : closeReviewSeat(read.terminal.address, read.seat, published.pr, read.receipt.subject_sha, closeTerminal);
  return { ...published, seat_close, reviewer_model: read.reviewer_model };
}

/** Publish a bound receipt and close its seat after publication succeeds. */
export function publishSeatReceipt(input: ReviewCollectInput, read: SeatReceipt, closeTerminal: BoardHostPortsV1['closeTerminal']): ReviewCollectResult {
  const published = publishReceipt({ ...input, seat: read.reviewSeat }, read.receipt, read.profile);
  return finishCollection(published, read, closeTerminal);
}

/** The Supervisor keeps the terminal, session evidence and live slot reader. Only the locked publisher runs off-thread. */
export async function publishSeatReceiptAsync(
  { repoRoot, prNumber, env }: { repoRoot: string; prNumber: number; env: NodeJS.ProcessEnv },
  read: SeatReceipt,
  closeTerminal: BoardHostPortsV1['closeTerminal'],
  signal: AbortSignal,
): Promise<ReviewCollectResult> {
  signal.throwIfAborted();
  const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const cancel = () => Atomics.store(cancelled, 0, 1);
  const workerData: ReceiptJob = {
    repoRoot, prNumber, ghBin: env.REPO_HARNESS_GH_BIN, seat: read.reviewSeat, receipt: read.receipt, profile: read.profile, cancelled,
  };
  // Use the same credential-free routing environment as the detached Supervisor. Workers otherwise inherit process.env.
  const workerEnv = { ...agyEnvironment(env), REPO_HARNESS_HOME: repoHarnessHome(env),
    ...(env.GH_CONFIG_DIR === undefined ? {} : { GH_CONFIG_DIR: env.GH_CONFIG_DIR }) };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const published = await new Promise<ReviewPublishResult>((resolve, reject) => {
      const worker = new Worker(new URL('./review-collect-thread.ts', import.meta.url), { env: workerEnv, workerData });
      worker.once('message', (reply: ReceiptReply) => {
        if (reply.ok) resolve(reply);
        else reject(new ReviewPublishError(...reply.error));
      });
      worker.once('error', reject);
      worker.once('exit', code => reject(new ReviewPublishError('review_publish_unknown',
        `review publisher exited without a result (exit ${code}); inspect the PR before retrying`, 5, [], { inspect_required: true })));
    });
    return finishCollection(published, read, closeTerminal, signal);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function publishManually(input: ReviewCollectInput, read: SeatReceipt, host: BoardHostPortsV1): ReviewCollectResult {
  return publishSeatReceipt(input, read, address => {
    // Manual collection starts from a terminal address. Bind it to the same
    // repository listing the slot-aware close port uses before killing.
    const repository = read.terminal.labels[RH_LABEL.repository];
    if (repository !== undefined) host.seatTerminals(repository);
    return host.closeTerminal(address);
  });
}

export function collectReview(input: ReviewCollectInput, agy: AgyReviewSource, host: BoardHostPortsV1): ReviewCollectResult {
  return publishManually(input, readSeatReceipt(input, agy), host);
}

/** Replay the recorded cosign from the store and the native session. Return it with the launch that it signed. */
function recordedCombinedCosign(replay: CosignReplayInput) {
  let refusal: string;
  try {
    const result = replayCosign(replay);
    const reservation = readCosignLaunch(replay.env, replay.proposal.subject);
    if (result.status === 'completed' && reservation?.request.review.mode === 'combined') return { cosign: result.receipt, reservation };
    refusal = result.status === 'completed' ? 'the recorded cosign is standalone' : 'the cosign is ' + result.status;
  } catch (error) {
    refusal = errorMessage(error);
  }
  throw cosignFirst('the combined cosign is not verified: ' + refusal);
}

/**
 * Publish the review of a session that also decided a cosign, after that cosign is recorded.
 * Only this function reads such a terminal, and only a fresh replay admits it. The ordinary collector still
 * checks the seat, the packet, the live head and the review receipt.
 */
export function collectCombinedReview(
  input: ReviewCollectInput, cosignInput: CombinedCosignInput, agy: AgyReviewSource, host: BoardHostPortsV1,
): CombinedReviewCollectResult {
  const { cosign, reservation } = recordedCombinedCosign({ ...cosignInput, env: input.env ?? process.env });
  const terminal = hcGet(input.seat);
  const { labels, cwd } = terminal;
  if (terminal.argv?.at(-1) !== reservation.launch
    || labels[RH_LABEL.repository] !== reservation.request.subject.repository_id || labels[RH_LABEL.parent] !== String(reservation.parent)
    || cwd == null || realpathSync(cwd) !== realpathSync(cosignInput.worktree)) {
    throw invalid('terminal ' + input.seat + ' is not the recorded combined launch');
  }
  const read = readTerminalReceipt(input, terminal, agy);
  const { harness, actual_model } = read.receipt.reviewer;
  if (harness !== cosign.signer.harness || actual_model !== cosign.signer.actual_model) {
    throw invalid('the review receipt does not name the observed cosign signer');
  }
  return { cosign, review: publishManually(input, read, host) };
}
