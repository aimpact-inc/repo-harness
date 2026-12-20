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
import { readSeatSession } from '../board/seats-dispatch/seat-reset-store';
import { piAgentDir } from '../pi-agent-dir';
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
const HC_APP: Readonly<Record<ReviewRuntimeId, string>> = { claude: 'claude-code', codex: 'codex', pi: 'pi' };

function readTranscript(host: ReviewRuntimeId, id: string, path: string, cwd: string, home: string, env: NodeJS.ProcessEnv) {
  const root = resolveHostConfigDirOverride(host, home, env) ?? (host === 'pi' ? piAgentDir(home, {}) : join(home, '.' + host));
  const file = basename(path);
  if (host === 'claude') {
    assert(path === join(root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl'));
  } else if (host === 'pi') {
    const project = '--' + cwd.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-') + '--';
    assert(path === join(root, 'sessions', project, file) && file.endsWith('_' + id + '.jsonl'));
  } else {
    const rollout = /^rollout-(\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/u.exec(file);
    assert(rollout && rollout[4] === id && path === join(root, 'sessions', rollout[1], rollout[2], rollout[3], file));
  }
  assert(realpathSync(path) === path);
  if (host !== 'claude') {
    const suffix = (host === 'pi' ? '_' : '-') + id + '.jsonl';
    assert(readdirSync(dirname(path)).filter(name => name.endsWith(suffix)).length === 1);
  }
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
        if (host === 'claude') assert(row.sessionId === id && row.cwd === cwd && row.type === row.message.role);
        else assert(row.type === 'message');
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

/** caller_assignment proves the logical seat. SessionStart and the live host supply the concrete turn. */
export function readCosignInitiator({ repository_id, env, callerAssignment }: CosignInitiatorInput, ports = local): CosignActorV1 {
  try {
    const address = env.HC_TERMINAL_ID;
    assert(address && isHcAddress(address) && /^[1-9][0-9]*$/u.test(repository_id));
    const caller = callerAssignment();
    assert(caller.ok === true && isRecord(caller.result) && caller.result.repository_id === repository_id
      && caller.result.role === 'orchestrator' && caller.result.thread_id === ORCHESTRATOR_THREAD_ID);
    const { role, repository_id: repository } = caller.result;
    const terminal = ports.hcGet(address, { env });
    assert(terminal.address === address && terminal.state === 'live' && terminal.status?.state === 'working'
      && terminal.labels[RH_LABEL.seat] === role && terminal.labels[RH_LABEL.repository] === repository);
    // Codex clears both seat variables. Any that remain must agree with the binding and the labelled terminal.
    const codex = terminal.status.app === HC_APP.codex;
    assert((env[SEAT_ENV] === role || (codex && env[SEAT_ENV] === undefined))
      && (env[SEAT_REPOSITORY_ENV] === repository || (codex && env[SEAT_REPOSITORY_ENV] === undefined)));
    const session = ports.readSeatSession({ seat: role, repository });
    // agy identifies a conversation by its directory only. Its planner entries cannot corroborate the session ID.
    assert(session && isReviewRuntimeId(session.host) && session.sessionId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(session.sessionId));
    const { host, sessionId, transcriptPath } = session;
    assert(terminal.status.app === HC_APP[host] && (!codex || env.CODEX_THREAD_ID === sessionId)
      && terminal.foreground && basename(terminal.foreground.argv[0] ?? '') === host
      && (terminal.foreground.name === host || (host === 'pi' && terminal.foreground.name === 'node'))
      && terminal.status_ms != null && terminal.cwd && isAbsolute(terminal.cwd));
    const cwd = realpathSync(terminal.cwd);
    assert(isAbsolute(terminal.foreground.cwd) && realpathSync(terminal.foreground.cwd) === cwd);
    const text = readTranscript(host, sessionId, transcriptPath, cwd, ports.osAccountHome(), env);
    const actual_model = currentModel(host, sessionId, transcriptPath, cwd, Math.max(Date.parse(session.startedAt), terminal.status_ms), text);
    return Object.freeze({ session_id: sessionId, harness: host, actual_model });
  } catch {
    throw new Error('cosign refused: cannot verify the current orchestrator turn');
  }
}
