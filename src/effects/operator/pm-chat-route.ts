import { decodePmStopTarget } from '../../core/board/pm-input-result';
import { decodePmGoalInput, goalFingerprint } from '../../core/board/pm-goal-input';
import { decodePmChatMessage, PM_CHAT_TEXT_MAX_CHARS } from '../../core/board/mailbox';
import type { JsonValue } from '../../core/evidence/types';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import {
  decodeGoalChange,
  OPERATOR_PM_CHAT_ABORT_ROUTE,
  OPERATOR_PM_CHAT_MESSAGES_ROUTE,
  OPERATOR_PM_CHAT_ROUTE,
  OPERATOR_PM_THREAD_READ_ROUTE,
  OPERATOR_PM_INPUT_STATUS_ROUTE,
  OPERATOR_WHITEBOARD_GOAL_ROUTE,
  PM_CHAT_ACCEPTED_KIND,
  PM_CHAT_PROTOCOL,
  WHITEBOARD_GOAL_KIND,
  type PmChatAcceptedV1,
  type WhiteboardGoalV1,
} from '../../core/operator/pm-chat';
import { readBoardText } from '../../core/operator/whiteboard';
import { BoardEditError, goalText, replaceGoal } from '../../core/operator/whiteboard-edit';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { PmChatError, type PmChatFailure, type PmChatHost } from './pm-chat-host';
import { DIRECTION_UNAVAILABLE } from './unavailable-responses';
import { boardLines, type WhiteboardStore } from './whiteboard-store';
import { admitOperatorBody, type OperatorWriteRoute } from './write-channel';
import type { OperatorErrorResponseV1 } from './server';
import { OperatorWriteRefusal } from './write-run';
import type { PmSupervisorClient } from './pm-supervisor-client';

type Refusal = { readonly status: number; readonly message: string; readonly next_action: string };
type PmChatRefusalCode = PmChatFailure | 'text_too_long' | 'runtime_not_enabled' | 'agents_config_unavailable' | 'goal_changed' | 'goal_invalid' | 'goal_same' | 'goal_private' | 'report_failed' | 'write_failed';

export const PM_CHAT_REFUSALS: Readonly<Record<PmChatRefusalCode, Refusal>> = Object.freeze({
  ...DIRECTION_UNAVAILABLE,
  turn_active: { status: 409, message: 'The PM still answers the last message.', next_action: 'Wait for the answer, or stop it, then send again.' },
  no_active_turn: { status: 409, message: 'The PM is not answering a message.', next_action: 'There is nothing to stop.' },
  runtime_unavailable: { status: 503, message: 'Claude Code did not open a session.', next_action: 'Check that Claude Code is installed and signed in, then send again.' },
  runtime_not_enabled: { status: 422, message: 'Claude Code is not enabled.', next_action: 'Enable Claude Code under Hosts.' },
  agents_config_unavailable: { status: 503, message: 'The host config could not be read, so the enabled runtimes are unknown.', next_action: 'Check ~/.repo-harness/config.json, then retry.' },
  quote_missing: { status: 409, message: 'A quoted entry is no longer on the whiteboard.', next_action: 'Remove that quote, then send again.' },
  history_unreadable: { status: 503, message: 'The record of this conversation cannot be read.', next_action: 'Look at ~/.repo-harness/operator/pm-chat. Nothing was changed there.' },
  text_too_long: { status: 422, message: `The message is longer than ${PM_CHAT_TEXT_MAX_CHARS} characters.`, next_action: 'Shorten the message.' },
  goal_changed: { status: 409, message: 'The goal changed since the page read it.', next_action: 'Read the goal again, then change it.' },
  goal_same: { status: 409, message: 'The goal already says this.', next_action: 'There is nothing to change.' },
  goal_invalid: { status: 422, message: 'The whiteboard cannot hold this goal.', next_action: 'Use at most 8 short lines and 600 characters, without headings or code.' },
  goal_private: { status: 422, message: 'The goal holds a local path, an email address, a secret or a link that can hold one, and the whiteboard is as public as the repository.', next_action: 'Use public HTTPS links without credentials or session parameters.' },
  report_failed: { status: 503, message: 'GitHub did not take the change report, so nothing was changed.', next_action: 'Check `gh auth status`, then retry.' },
  write_failed: { status: 503, message: 'GitHub did not take the change of the whiteboard.', next_action: 'Read the whiteboard again, then retry.' },
});

function refuse(code: PmChatRefusalCode, detail?: string): OperatorWriteRefusal {
  const { status, message, next_action } = PM_CHAT_REFUSALS[code];
  return new OperatorWriteRefusal(status, code, detail === undefined ? message : `${message} ${detail}`, next_action);
}

export interface PmChatRouteInput {
  readonly host: () => PmChatHost;
  readonly store: WhiteboardStore;
  readonly enabled_runtimes: () => readonly string[];
  /** The durable Supervisor path, supplied only when the complete execution integration is available. */
  readonly queue?: PmSupervisorClient;
}

const accepted = ({ turn_id }: { readonly turn_id: string }) => {
  const body: PmChatAcceptedV1 = { protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_ACCEPTED_KIND, turn_id };
  return { status: 202, body: body as unknown as JsonValue };
};

async function hostCall<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PmChatError) throw refuse(error.code);
    throw error;
  }
}

function runtimeRefusal(input: PmChatRouteInput): OperatorWriteRefusal | null {
  try {
    return input.enabled_runtimes().includes('claude') ? null : refuse('runtime_not_enabled');
  } catch {
    return refuse('agents_config_unavailable');
  }
}

export function pmChatWriteRoutes(input: PmChatRouteInput): readonly OperatorWriteRoute[] {
  return [{
    id: 'pm_chat_messages',
    path: OPERATOR_PM_CHAT_MESSAGES_ROUTE,
    decode(fields, params) {
      const message = decodePmChatMessage(fields);
      const id = params[0]!;
      if (input.queue) return input.queue.inputOperation(id, message);
      return {
        operation: 'pm_chat_message', target: `pm_chat:${id}`, input: message as unknown as JsonValue,
        execute: async () => {
          if ([...message.text].length > PM_CHAT_TEXT_MAX_CHARS) throw refuse('text_too_long');
          const blocked = runtimeRefusal(input);
          if (blocked !== null) throw blocked;
          return accepted(await hostCall(() => input.host().start(id, { source: 'typed', ...message })));
        },
      };
    },
  }, {
    id: 'pm_chat_abort',
    path: OPERATOR_PM_CHAT_ABORT_ROUTE,
    decode(fields, params) {
      const id = params[0]!;
      if (input.queue) {
        const target = decodePmStopTarget(fields);
        if (!target) throw new Error('pm stop target invalid');
        return input.queue.stopOperation(id, target);
      }
      if (Object.keys(fields).length !== 0) throw new Error('pm chat invalid: abort');
      return { operation: 'pm_chat_abort', target: `pm_chat_abort:${id}`, input: { repository_id: id }, execute: async () => {
        return accepted(await hostCall(() => input.host().abort(id)));
      } };
    },
  }, {
    id: 'whiteboard_goal',
    path: OPERATOR_WHITEBOARD_GOAL_ROUTE,
    decode(fields, params) {
      const change = decodeGoalChange(fields);
      const id = params[0]!;
      return {
        operation: 'whiteboard_goal', target: `whiteboard:${id}`, input: { repository_id: id, ...change },
        execute: async requestId => {
          const signal = AbortSignal.timeout(60_000);
          const read = await input.store.read(id, signal);
          if (read.state !== 'ready') throw refuse(read.reason);
          const text = boardLines(read.snapshot.issue.body);
          let current: string;
          try { current = readBoardText(text).goal.sentence; } catch { throw refuse('goal_invalid', 'The whiteboard has a fault. Ask the PM to repair it.'); }
          if (current !== change.before) throw refuse('goal_changed');
          if (current === goalText(change.goal)) throw refuse('goal_same');
          let result;
          let effectStarted = false;
          try {
            result = await input.store.change(id, text, report => replaceGoal(text, change.goal, report),
              { why: 'The owner edited the goal on the whiteboard page.', decided_by: 'owner', affects: 'The PM compares the entries with the new goal.' }, signal,
              { begin: () => { effectStarted = true; }, report: () => { effectStarted = true; } });
          } catch (error) {
            if (error instanceof BoardEditError) throw refuse('goal_invalid', error.message);
            throw error;
          }
          if (!result.ok && effectStarted) throw new Error('whiteboard_goal_outcome_unknown');
          if (!result.ok) throw refuse(result.code === 'changed' ? 'goal_changed' : result.code === 'same' ? 'goal_same' : result.code === 'private' ? 'goal_private' : result.code);
          // The goal is on the board. A PM that cannot start now sees the new board with the next message.
          const goal = readBoardText(result.text).goal.sentence;
          let admitted = false;
          if (input.queue) {
            const source = decodePmGoalInput({ source:'goal', board_issue:read.snapshot.issue.number,
              report:result.report, goal_sha256:goalFingerprint(goal) });
            // The board write is settled; a missing queue response cannot authorize a replay of that write.
            if (source !== null && readBoardText(result.text).goal.source === source.report) {
              const followup = input.queue.goalOperation(id, source);
              try { admitted = (await followup.execute(requestId)).status === 202; }
              catch { admitted = (await followup.reconcile?.(requestId).catch(() => null))?.status === 202; }
            }
          } else {
            admitted = runtimeRefusal(input) === null && await input.host().start(id, { source: 'goal', text: goal, quotes: [] }).then(() => true, () => false);
          }
          const body: WhiteboardGoalV1 = { protocol: PM_CHAT_PROTOCOL, kind: WHITEBOARD_GOAL_KIND, report: result.report, pm_accepted: admitted };
          return { status: 200, body: body as unknown as JsonValue };
        },
      };
    },
  }];
}

export function createPmChatRead(host: () => PmChatHost, known: (repositoryId: string) => boolean, durable = false) {
  return (read: OperatorRead): boolean => {
    const { request, response, headOnly, url } = read;
    const route = OPERATOR_PM_CHAT_ROUTE.exec(url.pathname);
    if (route === null) return false;
    if (rejectQuery(read, 'The PM chat accepts no query parameters.', 'Remove query parameters.')) return true;
    const refusal = (code: PmChatRefusalCode) => {
      const { status, message, next_action } = PM_CHAT_REFUSALS[code];
      sendRefusal(request, response, status, errorBody(code, message, next_action), headOnly);
      return true;
    };
    if (!known(route[1]!)) return refusal('repository_not_found');
    if (durable) {
      sendRefusal(request, response, 410, errorBody('pm_chat_retired', 'The resident PM chat was retired.', 'Read the native PM Thread instead.'), headOnly);
      return true;
    }
    try {
      sendJson(response, 200, host().view(route[1]!), headOnly);
      return true;
    } catch (error) {
      if (error instanceof PmChatError) return refusal(error.code);
      throw error;
    }
  };
}


/** Native authenticated read-only projection from the existing Supervisor, never the old resident session. */
export async function readPmThread(input: OperatorRead, queue: PmSupervisorClient | undefined, token: string): Promise<void> {
  const { request, response, url } = input;
  if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
    sendRefusal(request, response, 403, errorBody('origin_not_allowed', 'Only the native desktop channel can read a PM Thread.', 'Use the desktop app.'));
    return;
  }
  if (rejectQuery(input, 'A PM Thread read takes no query parameters.', 'Remove query parameters.')) return;
  const admission = await admitOperatorBody({ request, token });
  if (!admission.ok) {
    const { status, body, close } = admission.reply;
    sendRefusal(request, response, status, body as unknown as OperatorErrorResponseV1, false, close ? { Connection: 'close' } : {});
    return;
  }
  const statusRoute = OPERATOR_PM_INPUT_STATUS_ROUTE.exec(url.pathname);
  const id = statusRoute?.[1] ?? OPERATOR_PM_THREAD_READ_ROUTE.exec(url.pathname)?.[1];
  let expected: { id: string; digest: string } | null = null;
  const before = admission.fields.before_seq ?? null;
  try {
    if (!id) throw new Error('missing project');
    if (statusRoute) {
      const { request_id, ...fields } = admission.fields;
      const requestId = parseOperatorRequestId(request_id);
      if (!requestId) throw new Error('invalid request ID');
      const message = decodePmChatMessage(fields);
      if ([...message.text].length > PM_CHAT_TEXT_MAX_CHARS) throw new Error('input too long');
      expected = { id: requestId, digest: sha256Prefixed(canonicalize(message as unknown as JsonValue)) };
    } else if (Object.keys(admission.fields).some(field => field !== 'before_seq')
      || (before !== null && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1))) throw new Error('invalid cursor');
  } catch {
    sendRefusal(request, response, 400, errorBody('invalid_body', 'The PM Thread request is invalid.', 'Check the selected project, request and page cursor.'));
    return;
  }
  if (!queue) {
    sendRefusal(request, response, 503, errorBody('pm_thread_unavailable', 'The durable PM Thread is not available.', 'Check the project Supervisor.'));
    return;
  }
  if (response.destroyed) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once('close', abort);
  try {
    const view = expected === null
      ? await queue.thread(id, before as number | null, controller.signal)
      : await queue.status(id, expected.id, expected.digest, controller.signal);
    if (!controller.signal.aborted) sendJson(response, 200, view as unknown as JsonValue);
  } catch {
    if (!response.destroyed) sendRefusal(request, response, 503, errorBody('pm_thread_unavailable', 'The durable PM Thread could not be read.', 'Check the project Supervisor and try again.'));
  } finally { response.off('close', abort); }
}
