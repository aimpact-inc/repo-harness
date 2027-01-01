import type { JsonValue } from '../../core/evidence/types';
import {
  decodeEnvironmentChatAbortRequest,
  decodeEnvironmentChatMessageRequest,
  ENVIRONMENT_CHAT_ACCEPTED_KIND,
  ENVIRONMENT_CHAT_PROTOCOL,
  ENVIRONMENT_CHAT_TEXT_MAX_CHARS,
  environmentChatTextTooLong,
  isEnvironmentChatRuntimeId,
  type EnvironmentChatAcceptedV1,
} from '../../core/operator/environment-chat';
import type { SetupSnapshotV3 } from '../../core/setup/types';
import { EnvironmentChatHostError, type EnvironmentChatHost, type EnvironmentChatHostFailure } from './environment-chat-host';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { admitOperatorBody } from './write-channel';
import type { OperatorErrorResponseV1 } from './server';
import { isEnvironmentChatSessionId } from '../../core/operator/environment-chat';

/**
 * The environment chat routes (G40): send a message, abort the running turn,
 * and read the folded view. Both writes go through the one console write
 * channel, so each one has an intent and a result record in the audit log.
 */
const SESSION_ID = '([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
export const OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH = "/api/v1/environment/chat/history";
export const OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE = /^\/api\/v1\/environment\/chat\/messages$/u;
export const OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE = new RegExp(`^\\/api\\/v1\\/environment\\/chat\\/${SESSION_ID}\\/abort$`, 'u');
export const OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE = new RegExp(`^\\/api\\/v1\\/environment\\/chat\\/${SESSION_ID}$`, 'u');

export type EnvironmentChatFailure =
  | EnvironmentChatHostFailure
  | 'runtime_not_enabled'
  | 'action_not_repairable'
  | 'text_too_long'
  | 'agents_config_unavailable';

export const ENVIRONMENT_CHAT_REFUSALS: Readonly<Record<EnvironmentChatFailure, { readonly status: number; readonly message: string; readonly next_action: string }>> = Object.freeze({
  session_not_found: { status: 404, message: 'No environment chat session has this id.', next_action: 'Start a new environment chat.' },
  cleanup_unverified:{status:409,message:'The prior native cleanup could not be confirmed.',next_action:'Inspect the prior turn and its cleanup before continuing. No new process was started.'},
  turn_active: { status: 409, message: 'This environment chat session is running a turn.', next_action: 'Wait for the turn to end, or abort it, then send again with a new request_id.' },
  no_active_turn: { status: 409, message: 'This environment chat session is not running a turn.', next_action: 'Read the session view; there is nothing to abort.' },
  runtime_not_enabled: { status: 422, message: 'The runtime is not enabled.', next_action: 'Enable the runtime under Hosts, or choose an enabled runtime.' },
  runtime_not_restrictable: { status: 422, message: 'The environment chat cannot restrict this runtime to the rh tools, so it does not open it.', next_action: 'Choose Claude Code for the environment chat, or run the suggested command in a terminal.' },
  action_not_repairable: { status: 422, message: 'The action is not a needs_agent check of the current setup snapshot.', next_action: 'Refresh the Environment page, then use the fix button of a listed check.' },
  text_too_long: { status: 422, message: `The message is longer than ${ENVIRONMENT_CHAT_TEXT_MAX_CHARS} characters.`, next_action: 'Shorten the message, then send it with a new request_id.' },
  agents_config_unavailable: { status: 503, message: 'The host config could not be read, so the enabled runtimes are unknown.', next_action: 'Check ~/.repo-harness/config.json, then retry.' },
  runtime_unavailable: { status: 503, message: 'The runtime did not open a session.', next_action: 'Check that the runtime is installed and signed in, then retry with a new request_id.' },
});

function refusal(code: EnvironmentChatFailure): OperatorWriteRefusal {
  const entry = ENVIRONMENT_CHAT_REFUSALS[code];
  return new OperatorWriteRefusal(entry.status, code, entry.message, entry.next_action);
}

function accepted(value: { readonly session_id: string; readonly turn_id: string }): { readonly status: 202; readonly body: JsonValue } {
  const body: EnvironmentChatAcceptedV1 = { protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_ACCEPTED_KIND, session_id: value.session_id, turn_id: value.turn_id };
  return { status: 202, body: body as unknown as JsonValue };
}

async function hostCall<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof EnvironmentChatHostError) throw refusal(error.code);
    throw error;
  }
}

export interface EnvironmentChatRouteInput {
  readonly host: () => EnvironmentChatHost;
  /** The enabled runtimes of the host config; throws when the config cannot be read. */
  readonly enabled_runtimes: () => readonly string[];
  /** The setup snapshot cache that the Environment page shows. */
  readonly read_setup: () => SetupSnapshotV3;
}

export function environmentChatMessagesWriteRoute(input: EnvironmentChatRouteInput): OperatorWriteRoute {
  return {
    id: 'environment_chat_messages',
    path: OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE,
    decode(fields) {
      const request = decodeEnvironmentChatMessageRequest(fields);
      return {
        operation: 'environment_chat_message',
        // A new session has no id yet, so every new session shares one lock.
        target: request.session_id === null ? 'environment_chat' : `environment_chat:${request.session_id}`,
        input: request as unknown as JsonValue,
        execute: async () => {
          if (environmentChatTextTooLong(request.text)) throw refusal('text_too_long');
          if (request.runtime !== null) {
            let enabled: readonly string[];
            try { enabled = input.enabled_runtimes(); } catch { throw refusal('agents_config_unavailable'); }
            if (!enabled.includes(request.runtime)) throw refusal('runtime_not_enabled');
            if (!isEnvironmentChatRuntimeId(request.runtime)) throw refusal('runtime_not_restrictable');
          }
          if (request.action_id !== null) {
            let snapshot: SetupSnapshotV3 | null;
            try { snapshot = input.read_setup(); } catch { snapshot = null; }
            const check = snapshot?.status === 'ready' ? snapshot.checks.find(candidate => candidate.id === request.action_id) : undefined;
            if (check?.status !== 'needs_agent') throw refusal('action_not_repairable');
          }
          const started = await hostCall(() => input.host().start({
            session_id: request.session_id,
            runtime: request.runtime !== null && isEnvironmentChatRuntimeId(request.runtime) ? request.runtime : null,
            model: request.model,
            text: request.text,
            source: request.source,
            action_id: request.action_id,
          }));
          return accepted(started);
        },
      };
    },
  };
}

export function environmentChatAbortWriteRoute(input: Pick<EnvironmentChatRouteInput, 'host'>): OperatorWriteRoute {
  return {
    id: 'environment_chat_abort',
    path: OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE,
    decode(fields, params) {
      decodeEnvironmentChatAbortRequest(fields);
      const sessionId = params[0]!;
      return {
        operation: 'environment_chat_abort',
        target: `environment_chat:${sessionId}`,
        input: { session_id: sessionId },
        execute: async () => accepted(await hostCall(() => input.host().abort(sessionId))),
      };
    },
  };
}


/** Explicit native-only read; no write request ID, no process admission and no new store. */
export async function readEnvironmentChatHistory(input: OperatorRead, token: string, host: () => EnvironmentChatHost, isClosed: () => boolean): Promise<void> {
  const { request, response } = input;
  if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
    sendRefusal(request,response,403,errorBody('origin_not_allowed','Only the native desktop channel can read Environment history.','Use the desktop app.'));
    return;
  }
  if (rejectQuery(input,'Environment history takes no query parameters.','Remove query parameters.')) return;
  const admission = await admitOperatorBody({request,token});
  if (!admission.ok) {
    const {status,body,close}=admission.reply;
    sendRefusal(request,response,status,body as unknown as OperatorErrorResponseV1,false,close?{Connection:'close'}:{});
    return;
  }
  const keys = Object.keys(admission.fields);
  const sid = admission.fields.session_id;
  const scope = keys.length === 2 && keys.includes('session_id') && keys.includes('draft_scope')
    && admission.fields.draft_scope === true && (sid === null || isEnvironmentChatSessionId(sid));
  if (!scope && keys.length !== 0 && (keys.length !== 1 || keys[0] !== 'session_id' || !isEnvironmentChatSessionId(sid))) {
    sendRefusal(request,response,400,errorBody('invalid_body','Environment history expects an empty object, one session ID, or an exact draft scope request.','Read the selected session again.'));
    return;
  }
  if (response.destroyed) return;
  if (isClosed()) {
    sendRefusal(request,response,503,errorBody('runtime_unavailable','Environment history is unavailable.','Try again.'));
    return;
  }
  const value = scope ? host().draftScope(sid as string | null) : keys.length === 0 ? host().history() : host().historyView(sid as string);
  if (value === null) {
    sendRefusal(request,response,404,errorBody('session_not_found','The recorded session is not available.','Refresh Environment history.'));
    return;
  }
  sendJson(response,200,value as unknown as JsonValue);
}
