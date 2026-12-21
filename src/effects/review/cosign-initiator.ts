import { strict as assert } from 'node:assert';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { ORCHESTRATOR_THREAD_ID } from '../../core/board/mailbox';
import { SEAT_ENV, SEAT_REPOSITORY_ENV, seatSessionPath, type SeatResetIdentity } from '../../core/board/seats-dispatch/seat-reset';
import { isRecord } from '../../core/evidence/is-record';
import type { CosignActorV1 } from '../../core/review/cosign';
import { modelFamily } from '../../core/review/model-family';
import { isReviewRuntimeId, type ReviewRuntimeId } from '../../core/review/review-runtimes';
import { parseSessionLog } from '../../core/review/session-log';
import type { MailboxClientResponse } from '../board/mailbox-client-protocol';
import type { MailboxCosignCaller } from '../board/mailbox-cosign';
import { readSeatSession } from '../board/seats-dispatch/seat-reset-store';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { configuredGitBinary, withoutRepositorySelectingGitEnv } from '../git/runner';
import { nativePiAgentEnv, piAgentDir } from '../pi-agent-dir';
import { osAccountHome } from '../runtime/os-account-home';
import { resolveHostConfigDirOverride } from '../runtime/seat-sandbox';
import { hcGet } from '../terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../terminal/herdr-labels';
import { readSessionFile } from './seat-session-evidence';

export interface CosignInitiatorInput {
  readonly repository_id: string;
  readonly env: NodeJS.ProcessEnv;
  readonly callerAssignment: () => MailboxClientResponse;
}

function localSession(identity: SeatResetIdentity) {
  const path = seatSessionPath(identity);
  const entry = lstatSync(path);
  assert(entry.isFile() && entry.nlink === 1 && realpathSync(path) === join(realpathSync('/tmp'), relative('/tmp', path)));
  return readSeatSession(identity);
}

const local = { hcGet, readSeatSession: localSession, osAccountHome };
type TurnPorts = Pick<typeof local, 'hcGet' | 'osAccountHome'>;
type BoundSession = Omit<MailboxCosignCaller, 'assignment_id'>;
const HC_APP: Readonly<Record<ReviewRuntimeId, string>> = { claude: 'claude-code', codex: 'codex', pi: 'pi' };
const GIT_TIMEOUT_MS = 10_000;

/**
 * The directory that holds the transcripts of `cwd`. Codex adds one directory level each for year, month and day.
 * An isolated Pi profile links its sessions to the native profile, so Pi transcripts are read from the native directory.
 */
function sessionDirectory(host: ReviewRuntimeId, cwd: string, home: string, env: NodeJS.ProcessEnv): string {
  const root = resolveHostConfigDirOverride(host, home, host === 'pi' ? nativePiAgentEnv(env) : env)
    ?? (host === 'pi' ? piAgentDir(home, {}) : join(home, '.' + host));
  if (host === 'claude') return join(root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  if (host === 'pi') return join(root, 'sessions', '--' + cwd.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-') + '--');
  return join(root, 'sessions');
}

/** Pi and Codex put a start time before the session ID in the file name. */
function namedTranscripts(host: 'codex' | 'pi', id: string, directory: string): string[] {
  const suffix = (host === 'pi' ? '_' : '-') + id + '.jsonl';
  return readdirSync(directory).filter(name => name.endsWith(suffix)).map(name => join(directory, name));
}

function subdirectories(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(directory, entry.name));
}

/** Select the one transcript of a bound session by name, so that no other transcript is opened. */
function locateTranscript(host: ReviewRuntimeId, id: string, sessions: string): string {
  if (host === 'claude') return join(sessions, id + '.jsonl');
  const directories = host === 'pi' ? [sessions]
    : subdirectories(sessions).flatMap(subdirectories).flatMap(subdirectories);
  const found = directories.flatMap(directory => namedTranscripts(host, id, directory));
  assert(found.length === 1);
  return found[0]!;
}

function readTranscript(host: ReviewRuntimeId, id: string, path: string, sessions: string) {
  const file = basename(path);
  if (host === 'claude') {
    assert(path === join(sessions, id + '.jsonl'));
  } else if (host === 'pi') {
    assert(path === join(sessions, file) && file.endsWith('_' + id + '.jsonl'));
  } else {
    const rollout = /^rollout-(\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/u.exec(file);
    assert(rollout && rollout[4] === id && path === join(sessions, rollout[1], rollout[2], rollout[3], file));
  }
  assert(realpathSync(path) === path);
  if (host !== 'claude') assert(namedTranscripts(host, id, dirname(path)).length === 1);
  return new TextDecoder('utf-8', { fatal: true }).decode(readSessionFile(path));
}

/** The shared parser projects away native session IDs, times and end markers. Check these on the same bytes. */
function currentModel(host: ReviewRuntimeId, id: string, path: string, cwd: string, since: number, text: string): string {
  const lines = text.split('\n').filter(line => line.trim());
  let start = 0;
  let activeTurn: string | null = null;
  let observedAt = NaN;
  let lastModel: unknown;
  for (const [index, line] of lines.entries()) {
    const first = index === 0;
    const row: unknown = JSON.parse(line);
    assert(isRecord(row) && typeof row.type === 'string' && row.type !== 'session_end' && row.isSidechain !== true && !row.agentId);
    assert(row.sessionId === undefined || row.sessionId === id);
    if (host === 'codex') {
      const payload = row.payload;
      assert(isRecord(payload) && (row.type === 'session_meta') === first);
      if (first) assert(payload.id === id && payload.cwd === cwd && payload.source === 'cli');
      if (row.type === 'event_msg' && payload.type === 'task_started') {
        assert(typeof payload.turn_id === 'string' && payload.turn_id);
        start = index;
        activeTurn = payload.turn_id;
        observedAt = NaN;
      } else if (row.type === 'event_msg' && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
        activeTurn = null;
      } else if (row.type === 'turn_context' || row.type === 'token_usage_record') {
        assert(activeTurn && payload.turn_id === activeTurn && (payload.cwd === undefined || payload.cwd === cwd));
      } else if (row.type === 'response_item') {
        assert(payload.turn_id === undefined || payload.turn_id === activeTurn);
        observedAt = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      }
    } else {
      if (host === 'pi') {
        assert((row.type === 'session') === first);
        if (first) assert(row.id === id && row.cwd === cwd && !row.parentSession && typeof row.timestamp === 'string'
          && new Date(row.timestamp).toISOString() === row.timestamp
          && basename(path) === row.timestamp.replace(/[:.]/gu, '-') + '_' + id + '.jsonl');
      }
      assert(row.type !== 'response_item');
      if (row.message !== undefined || row.type === 'assistant' || row.type === 'user' || row.type === 'message') {
        assert(isRecord(row.message));
        if (host === 'claude') {
          assert(row.sessionId === id && row.type === row.message.role && typeof row.cwd === 'string' && isAbsolute(row.cwd));
          // Require a new user turn after the last cwd mismatch. The shared parser keeps tool results in the same turn.
          if (row.cwd !== cwd) start = index + 1;
        } else assert(row.type === 'message');
        if (row.message.role === 'assistant') {
          observedAt = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
          lastModel = row.message.model;
          if (host === 'pi' ? row.message.stopReason !== 'toolUse'
            : row.message.stop_reason != null && row.message.stop_reason !== 'tool_use') observedAt = NaN;
        }
      }
    }
    if (row.subtype === 'turn_duration') observedAt = NaN;
  }
  assert(observedAt >= since && observedAt <= Date.now() && (host !== 'codex' || activeTurn));
  // Codex creates a parsed turn only on the first item or model. A bare task_started supersedes the previous turn.
  const log = parseSessionLog(host, start ? lines.slice(start).join('\n') : text);
  const turn = log.turns.at(-1);
  // An unrecognized response item cannot supply a fresh timestamp for a prior call.
  const last = log.entries.filter(entry => entry.kind === 'message' || entry.hostKind === 'response_item').at(-1);
  assert(turn && last?.kind === 'message' && last.turn === turn.id && last.role === 'assistant'
    && last.parts.some(part => part.kind === 'tool_call')
    && log.entries.some(entry => entry.kind === 'message' && entry.turn === turn.id && entry.role === 'user'));
  const [model] = turn.models;
  assert(turn.models.length === 1 && (host === 'codex' || lastModel === model)
    && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(model) && modelFamily(model));
  return model;
}

/** The bound terminal must run a turn of the bound host now. Its status time is the earliest time of that turn. */
function workingTerminal({ repository_id, session_id, host, hc_address }: BoundSession, env: NodeJS.ProcessEnv, ports: TurnPorts) {
  // agy identifies a conversation by its directory only. Its planner entries cannot corroborate the session ID.
  // The seat binds its own session ID, which selects a file name. The ID pattern keeps it inside the transcript directory.
  assert(isReviewRuntimeId(host) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(session_id)
    && isHcAddress(hc_address) && /^[1-9][0-9]*$/u.test(repository_id));
  const terminal = ports.hcGet(hc_address, { env });
  assert(terminal.address === hc_address && terminal.state === 'live' && terminal.status?.state === 'working'
    && terminal.labels[RH_LABEL.seat] === 'orchestrator' && terminal.labels[RH_LABEL.repository] === repository_id
    && terminal.status.app === HC_APP[host]
    && terminal.foreground && basename(terminal.foreground.argv[0] ?? '') === host
    && (terminal.foreground.name === host || (host === 'pi' && terminal.foreground.name === 'node'))
    && terminal.status_ms != null && terminal.cwd && isAbsolute(terminal.cwd));
  const cwd = realpathSync(terminal.cwd);
  assert(isAbsolute(terminal.foreground.cwd) && realpathSync(terminal.foreground.cwd) === cwd);
  return { cwd, since: terminal.status_ms };
}

function readActor({ session_id, host }: BoundSession, path: string, sessions: string, cwd: string, since: number): CosignActorV1 {
  const text = readTranscript(host, session_id, path, sessions);
  return Object.freeze({ session_id, harness: host, actual_model: currentModel(host, session_id, path, cwd, since, text) });
}

function unverified(): Error {
  return new Error('cosign refused: cannot verify the current orchestrator turn');
}

/** caller_assignment proves the logical seat. SessionStart and the live host supply the concrete turn. */
export function readCosignInitiator({ repository_id, env, callerAssignment }: CosignInitiatorInput, ports = local): CosignActorV1 {
  try {
    const hc_address = env.HC_TERMINAL_ID;
    const caller = callerAssignment();
    assert(hc_address && caller.ok === true && isRecord(caller.result) && caller.result.repository_id === repository_id
      && caller.result.role === 'orchestrator' && caller.result.thread_id === ORCHESTRATOR_THREAD_ID);
    const { role } = caller.result;
    const session = ports.readSeatSession({ seat: role, repository: repository_id });
    assert(session && isReviewRuntimeId(session.host) && session.sessionId);
    const bound: BoundSession = { repository_id, session_id: session.sessionId, host: session.host, hc_address };
    const { cwd, since } = workingTerminal(bound, env, ports);
    // Codex clears both seat variables. Any that remain must agree with the binding and the labelled terminal.
    const codex = session.host === 'codex';
    assert((env[SEAT_ENV] === role || (codex && env[SEAT_ENV] === undefined))
      && (env[SEAT_REPOSITORY_ENV] === repository_id || (codex && env[SEAT_REPOSITORY_ENV] === undefined))
      && (!codex || env.CODEX_THREAD_ID === session.sessionId));
    const sessions = sessionDirectory(session.host, cwd, ports.osAccountHome(), env);
    // Pi records the path through its isolated profile. Only its file name selects the native transcript.
    const path = session.host === 'pi' ? join(sessions, basename(session.transcriptPath)) : session.transcriptPath;
    return readActor(bound, path, sessions, cwd, Math.max(Date.parse(session.startedAt), since));
  } catch {
    throw unverified();
  }
}

/**
 * Read the actor in the Supervisor, from the current orchestrator assignment and the registered checkout of its repository.
 * `env` belongs to the service, so it selects host directories and the hc core and never identifies the caller. The sandbox
 * of the seat can hide its SessionStart record, so the bound session ID selects the transcript.
 */
export function readSupervisorCosignInitiator(
  caller: MailboxCosignCaller, repoRoot: string, env: NodeJS.ProcessEnv, ports: TurnPorts = local,
): CosignActorV1 {
  try {
    const { cwd, since } = workingTerminal(caller, env, ports);
    const gitEnv = withoutRepositorySelectingGitEnv(env);
    const repository = (path: string) => resolveGitCommonDirectory(path, configuredGitBinary(gitEnv), GIT_TIMEOUT_MS, gitEnv);
    assert(repository(cwd) === repository(repoRoot));
    const sessions = sessionDirectory(caller.host, cwd, ports.osAccountHome(), env);
    return readActor(caller, locateTranscript(caller.host, caller.session_id, sessions), sessions, cwd, since);
  } catch {
    throw unverified();
  }
}
