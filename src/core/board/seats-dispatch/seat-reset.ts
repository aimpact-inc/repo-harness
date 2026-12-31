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
/** The Supervisor may restart an idle orchestrator from 62.5 percent of the bound: 20 MiB for Claude and Pi, 2.5 MiB for Antigravity. */
export const seatSoftRestartBytes = (host: InteractiveResetHost): number => seatResetTranscriptBytes(host) * 5 / 8;

/** The one action that the Stop hook records in the request and the Supervisor carries out. */
export type SeatResetAction = 'reset';

export function isSeatResetAction(value: unknown): value is SeatResetAction {
  return value === 'reset';
}

export function seatResetCommand(host: Exclude<InteractiveResetHost, 'antigravity'> = 'claude'): '/clear' | '/new' {
  return host === 'pi' ? '/new' : '/clear';
}

export function seatExitCommand(host: InteractiveResetHost = 'claude'): '/exit' | '/quit' {
  return host === 'pi' ? '/quit' : '/exit';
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

/** A retained key-attempt fence. The reset command holds a separate lock while the request is active. */
export const seatResetClaimPath = (identity: SeatResetIdentity, requestedAt: string): string => `${seatResetDirectory(identity)}/claim-${requestTimestamp(requestedAt)}`;
export const seatResetRelaunchPath = (identity: SeatResetIdentity, requestedAt: string): string => `${seatResetDirectory(identity)}/relaunch-${requestTimestamp(requestedAt)}.sh`;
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

export const SEAT_HANDOFF_WRITE_COMMAND = 'rh seats handoff --write';

export const HANDOFF_SECTIONS = [
  'Board pointers', 'Open blockers', 'Resume checklist',
] as const;

export const RESUME_CHECKLIST = [
  'Board state: `rh board read --parent <n> --json` (or `rh board parents --json`).',
  'Seats: `hc ls --label repo-harness.repository=<repository-id>` and `herdr-app ls`.',
  'Quota: `rh quota`.',
];

/** Minimal board-pointer handoff template (do not duplicate issue/PR board state). */
export function seatHandoffTemplate(): string {
  return [
    '## Board pointers',
    '',
    '- Active parent: #<n>',
    '- Newest plan URL: <comment-url or none>',
    '- Open PRs / pending decision URLs: <urls or none>',
    '',
    '## Open blockers',
    '',
    '- <owner hold / stall / none>',
    '',
    '## Resume checklist',
    '',
    ...RESUME_CHECKLIST.map(item => `- ${item}`),
    '',
  ].join('\n');
}

/** The sections that the handoff text does not have as a `## <section>` line. */
export function missingHandoffSections(text: string): string[] {
  const headings = new Set(text.split('\n').map(line => line.trimEnd()));
  return HANDOFF_SECTIONS.filter(section => !headings.has(`## ${section}`));
}

const hostContextNotice = (host?: InteractiveResetHost): string => {
  if (host === 'claude') return 'Claude Code handles its context.';
  if (host === 'pi') return 'Pi handles its context.';
  if (host === 'antigravity') return 'Antigravity compacts its context into a lossy summary, so keep decisions on the board.';
  return 'The host handles its context.';
};

const FINISH_STEP = '0. Finish the planning and the dispatch that you have in hand. Start nothing new. Then write the handoff.';

const handoffWriteStep = (): string => [
  `1. Fill in the sections below. Pass the completed Markdown to \`${SEAT_HANDOFF_WRITE_COMMAND}\` using a quoted heredoc.`,
  '',
  `\`\`\`sh\n${SEAT_HANDOFF_WRITE_COMMAND} <<'RH_HANDOFF'\n${seatHandoffTemplate()}RH_HANDOFF\n\`\`\``,
].join('\n');

/** The steps that `seats handoff` prints. The Supervisor alone decides the restart, and a manual request lowers no size threshold. */
export function seatHandoffSteps(identity: SeatResetIdentity, host: InteractiveResetHost): string {
  return [
    `Recorded a reset request for this session in ${seatResetRequestPath(identity)}. No key was typed and no message was sent.`,
    FINISH_STEP,
    handoffWriteStep(),
    '2. The command prints HANDOFF-WRITTEN with the path and the SHA-256. Send it to no seat.',
    '3. Read your own pane. As the last command of this turn, run `rh seats input-checked <sequence>` with the newest input sequence. Add `--pending-input none --open-interaction none` only when the pane shows no unsent owner text and no open question or dialog. Then end your turn.',
    `The Supervisor alone decides the restart. This request lowers no threshold: a restart needs a transcript of at least ${seatSoftRestartBytes(host)} bytes (early) or ${seatResetTranscriptBytes(host)} bytes (hard). Unprocessed mail, also after its ACK, and each missing or unknown fact hold it.`,
    `When no restart follows, continue on the next prompt or wake: ${hostContextNotice(host)}`,
  ].join('\n');
}

/** The prompt that the Supervisor sends after the new-session signal. The resumed seat runs `rh seats ack-reset`. */
export function seatResumePrompt(identity: SeatResetIdentity, requestId: string): string {
  return `You are ${identity.seat}. Read ${seatHandoffPath(identity)}, then run \`rh seats ack-reset ${requestId}\`, then check the current state with git/gh and continue.`;
}
