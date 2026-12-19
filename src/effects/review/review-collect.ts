import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'fs';
import { basename, join, resolve } from 'path';
import { boardHostPorts } from '../terminal/herdr-board-ports';
import { hcGet, HerdrCoreError, type HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import { hcStatusClass } from '../../core/board/seats-dispatch/desk';
import { isReviewSeat, type SeatId } from '../../core/board/seats-settings';
import { piAgentDir } from '../pi-agent-dir';
import { osAccountHome } from '../runtime/os-account-home';
import { isJsonlReviewLaunch, parseReviewPacket, parseReviewWriterFamily, type ReviewPacketBinding } from '../../core/board/acceptance-gate/review';
import { errorMessage } from '../../core/evidence/error-message';
import { isRecord } from '../../core/evidence/is-record';
import type { ModelRelation } from '../../core/review/acceptance-receipt';
import { modelFamily } from '../../core/review/model-family';
import type { ReviewPublishReceipt, ReviewRecordSeat } from '../../core/review/review-publish';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { readRecordedInstallProfile } from '../host-config/install-state';
import {
  parseReceipt, publishReceipt, readPrHeadSha, ReviewPublishError, type ReviewPublishInput, type ReviewPublishResult,
} from './review-publish';
import { createGhRunner, ghJson, prHead } from './review-publish-gh';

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
  /** `not_review_seat`, `other_pr`, `caller_terminal`, `seat_not_done`, `launch_unbound`, or the hc reason of a close that failed. */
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
 */
function closeReviewSeat(terminal: HcTerminal, seat: string, pr: number, head: string): ReviewSeatCloseV1 {
  if (!isReviewSeat(seat as SeatId)) return { outcome: 'kept', reason: 'not_review_seat' };
  if (terminal.labels[RH_LABEL.pr] !== String(pr)) return { outcome: 'kept', reason: 'other_pr' };
  if (terminal.address === process.env.HC_TERMINAL_ID) return { outcome: 'kept', reason: 'caller_terminal' };
  const status = hcStatusClass(terminal.status?.state ?? null);
  if (status !== 'done' && status !== 'idle') return { outcome: 'kept', reason: 'seat_not_done' };
  if (!terminal.argv?.some(text => packetFor(text, pr, seat)?.head_sha === head)) return { outcome: 'kept', reason: 'launch_unbound' };
  const closed = boardHostPorts().closeTerminal(terminal.address);
  return closed.status === 'closed' ? { outcome: 'closed' } : { outcome: 'kept', reason: closed.reason };
}

const invalid = (message: string) => new ReviewPublishError('review_receipt_invalid', message, 2);

/** The directory pi-coding-agent's `getDefaultSessionDirPath` names: agent dir, `sessions`, then the cwd without its leading separator, `/`, `\` and `:` as `-`, wrapped in `--`. */
function piSessionDirectory(agentDir: string, cwd: string): string {
  return join(agentDir, 'sessions', '--' + resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--');
}

/** Claude Code keeps a project's sessions under `projects/<cwd with every non-alphanumeric as '-'>`. */
function claudeSessionDirectory(configDir: string, cwd: string): string {
  return join(configDir, 'projects', resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}

const envDirectory = (name: string, fallback: string): string => {
  const configured = process.env[name];
  return configured === undefined || configured === '' ? fallback : configured;
};

function jsonlIn(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.jsonl')).map((name) => join(directory, name));
  } catch {
    return [];
  }
}

/** The first line of a file, read in chunks: a Codex `session_meta` line carries the whole base instructions. */
function firstLine(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(65536);
    let text = '';
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0 && !text.includes('\n'); read = readSync(fd, chunk, 0, chunk.length, null)) text += chunk.toString('utf8', 0, read);
    return text.split('\n')[0]!;
  } finally { closeSync(fd); }
}

/** Codex writes `sessions/YYYY/MM/DD/rollout-*.jsonl` for every working directory; the `session_meta` line names the one of each. */
function codexSessionFiles(codexHome: string, cwd: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.jsonl')) {
        try {
          const meta = JSON.parse(firstLine(path));
          if (meta?.type === 'session_meta' && typeof meta.payload?.cwd === 'string' && realpathSync(meta.payload.cwd) === cwd) found.push(path);
        } catch { /* a file that is no rollout of this working directory */ }
      }
    }
  };
  walk(join(codexHome, 'sessions'));
  return found;
}

function textOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (typeof part?.text === 'string' && ['text', 'input_text', 'output_text'].includes(part.type) ? [part.text] : []));
}

/** Pi and Claude Code write `{ message: { role, content } }`; Codex writes `{ type: 'response_item', payload: { type: 'message', role, content } }`. */
function messageOf(entry: any): { role?: unknown; content?: unknown; model?: unknown } | undefined {
  return entry?.type === 'response_item' && entry.payload?.type === 'message' ? entry.payload : entry?.message;
}

interface SessionTurn {
  readonly models: Set<string>;
}

interface AssistantSegment {
  readonly text: string;
  readonly turn: SessionTurn;
}

/** Claude Code writes this name on messages that it makes itself, such as an API error. It names no model. */
const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

/** A model name the log can carry in a receipt: non-empty, bounded, no NUL. */
function loggedModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const model = value.trim();
  return model === '' || model === CLAUDE_SYNTHETIC_MODEL || model.includes('\0') || model.length > 512 ? null : model;
}

function oneModel(models: ReadonlySet<string>): string | null {
  return models.size === 1 ? [...models][0]! : null;
}

/** Claude Code records tool results as user-role entries; they stay inside the same review turn. */
function startsUserTurn(message: { role?: unknown; content?: unknown }): boolean {
  if (message.role !== 'user') return false;
  const content = message.content;
  return !(Array.isArray(content) && content.length > 0
    && content.every((part) => typeof part?.type === 'string' && part.type === 'tool_result'));
}

function readSession(path: string, launch: string, pr: number, seat: string): {
  readonly packet: CollectPacket | null;
  readonly assistant: readonly AssistantSegment[];
} | null {
  let bound = false;
  let packet: CollectPacket | null = null;
  const assistant: AssistantSegment[] = [];
  let genericTurn: SessionTurn = { models: new Set() };
  const codexTurns = new Map<string, SessionTurn>();
  let codexTurnId: string | null = null;
  let anonymousCodexTurn: SessionTurn | null = null;
  const codexTurn = (): SessionTurn => {
    if (codexTurnId !== null) {
      let turn = codexTurns.get(codexTurnId);
      if (turn === undefined) { turn = { models: new Set() }; codexTurns.set(codexTurnId, turn); }
      return turn;
    }
    return anonymousCodexTurn ??= { models: new Set() };
  };
  const addCodexModel = (turnId: unknown, value: unknown): void => {
    const model = loggedModel(value);
    if (model === null) return;
    const id = typeof turnId === 'string' && turnId !== '' ? turnId : codexTurnId;
    let turn: SessionTurn | undefined = id === null ? undefined : codexTurns.get(id);
    if (id !== null && turn === undefined) { turn = { models: new Set() }; codexTurns.set(id, turn); }
    (turn ?? codexTurn()).models.add(model);
  };
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain === true) continue;
    const codex = ['response_item', 'turn_context', 'event_msg', 'token_usage_record', 'session_meta'].includes(entry?.type);
    if (entry?.type === 'event_msg' && entry.payload?.type === 'task_started'
      && typeof entry.payload.turn_id === 'string' && entry.payload.turn_id !== '') {
      codexTurnId = entry.payload.turn_id;
    } else if (entry?.type === 'turn_context') {
      const turnId: string | null = typeof entry.payload?.turn_id === 'string' && entry.payload.turn_id !== ''
        ? entry.payload.turn_id : codexTurnId;
      if (turnId !== null) codexTurnId = turnId;
      addCodexModel(turnId, entry.payload?.model);
    } else if (entry?.type === 'token_usage_record') {
      addCodexModel(entry.payload?.turn_id, entry.payload?.model);
    }
    const message = messageOf(entry);
    if (!codex && message !== undefined) {
      if (startsUserTurn(message)) genericTurn = { models: new Set() };
      else if (message.role === 'assistant') {
        const model = loggedModel(message.model);
        if (model !== null) genericTurn.models.add(model);
      }
    }
    if (message?.role === 'user' && packet === null) {
      // Manual seats can receive the review packet in a later turn of the bound session.
      const text = textOf(message.content).join('\n');
      bound ||= text.includes(launch);
      if (bound) packet = packetFor(text, pr, seat);
    } else if (packet !== null && message?.role === 'assistant') {
      const turn = codex ? codexTurn() : genericTurn;
      for (const text of textOf(message.content)) assistant.push({ text, turn });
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
        found = { value, models: segment.turn.models };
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
function agyReply(transcript: string): { readonly reply: string; readonly models: ReadonlySet<string> } {
  let reply = '';
  let models = new Set<string>();
  for (const line of transcript.split('\n')) {
    if (line.trim() === '') continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { reply = ''; continue; }
    if (!isRecord(entry)) continue;
    if (entry.type === 'USER_INPUT' || entry.type === 'ERROR_MESSAGE') {
      reply = '';
      models = new Set();
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      const model = loggedModel(entry.model);
      if (model !== null) models.add(model);
      const callsTools = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
      reply = typeof entry.content === 'string' && !callsTools ? entry.content : '';
    }
  }
  return { reply, models };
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
    parsed = source.withTranscript(sessionId, transcriptPath, env, fd => agyReply(readFileSync(fd, 'utf8')));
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
  const piDirectory = piSessionDirectory(piAgentDir(home), realCwd);
  const claudeDirectory = claudeSessionDirectory(envDirectory('CLAUDE_CONFIG_DIR', join(home, '.claude')), realCwd);
  const files = [...jsonlIn(piDirectory), ...jsonlIn(claudeDirectory), ...codexSessionFiles(envDirectory('CODEX_HOME', join(home, '.codex')), realCwd)];
  const bound = files.flatMap(path => {
    const session = readSession(path, launch, pr, seat);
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

/** Publish a bound receipt and close its seat after publication succeeds. */
export function publishSeatReceipt(input: ReviewCollectInput, read: SeatReceipt): ReviewCollectResult {
  const { terminal, seat, reviewSeat, receipt, profile, reviewer_model } = read;
  const published = publishReceipt({ ...input, seat: reviewSeat }, receipt, profile);
  return { ...published, seat_close: closeReviewSeat(terminal, seat, input.prNumber, receipt.subject_sha), reviewer_model };
}

export function collectReview(input: ReviewCollectInput, agy: AgyReviewSource): ReviewCollectResult {
  return publishSeatReceipt(input, readSeatReceipt(input, agy));
}
