import type { JsonValue } from '../../core/evidence/types';
import { isRepositoryOnboardingToolAction } from '../../core/operator/repository-onboarding';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { operatorId } from '../../core/board/bbs/contract';
import { MAILBOX_FEEDBACK_MAX_BYTES } from '../../core/board/mailbox';
import { decodeReaders } from '../../core/evidence/decode-readers';
import { sha256Hex } from '../../core/evidence/sha256';
import { CONVERSATION_READ_MODES, createOperatorConversation, type ConversationPorts } from './conversation';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import type { OperatorErrorResponseV1 } from './server';
import { admitOperatorBody, type OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal, runOperatorWrite } from './write-run';

export const OPERATOR_CONVERSATION_READ_PATH = '/api/v1/conversation/read';
export const OPERATOR_CONVERSATION_OBSERVE_PATH = '/api/v1/conversation/observe';
export const OPERATOR_CONVERSATION_CLOSE_PATH = '/api/v1/conversation/close';
export const OPERATOR_CONVERSATION_FEEDBACK_ROUTE = /^\/api\/v1\/conversation\/feedback$/u;
export const OPERATOR_CONVERSATION_FOCUS_ROUTE = /^\/api\/v1\/conversation\/focus$/u;
export const OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE = /^\/api\/v1\/conversation\/shell-open$/u;
export const OPERATOR_CONVERSATION_SHELL_END_ROUTE = /^\/api\/v1\/conversation\/shell-end$/u;

const invalid = () => new OperatorWriteRefusal(400, 'invalid_body',
  'The request does not match the conversation route.', 'Check the selected conversation and request fields.');
const d = decodeReaders(() => { throw invalid(); });

export function createOperatorConversationRoute(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly token: string;
  readonly max_concurrency: number;
  readonly timeout_ms: number;
  readonly ports?: ConversationPorts;
}) {
  const service = createOperatorConversation(options);
  let sequence = 0;
  let selected = 0;

  function action(id: 'conversation_feedback' | 'conversation_focus', path: RegExp): OperatorWriteRoute {
    const feedback = id === 'conversation_feedback';
    return {
      id, path,
      decode(fields) {
        const keys = feedback ? ['repository_id', 'binding', 'body'] : ['repository_id', 'binding'];
        const args = d.obj(fields, keys, 'conversation');
        const repositoryId = operatorId(args.repository_id);
        const binding = d.match(args.binding, /^binding_[a-f0-9]{64}$/u, 'binding');
        const body = feedback ? d.match(args.body, /\S/u, 'body') : undefined;
        if (body !== undefined && (body.includes('\0') || Buffer.byteLength(body) > MAILBOX_FEEDBACK_MAX_BYTES)) throw invalid();
        const submit = service.prepare(repositoryId, binding, body);
        return {
          operation: id, target: `conversation:${repositoryId}`,
          // The audit binds the text to the UUID without receiving the message or any terminal address.
          input: { binding, body_sha256: body === undefined ? null : sha256Hex(body) },
          execute: async () => {
            await submit();
            return { status: 200, body: { status: feedback ? 'sent' : 'focused' } };
          },
        };
      },
    };
  }

  const shellOpen: OperatorWriteRoute = {
    id: 'conversation_shell_open', path: OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE,
    decode(fields) {
      const args=d.obj(fields,Object.hasOwn(fields,'tool_action')?['repository_id','tool_action']:['repository_id'],'shell');
      const repositoryId=operatorId(args.repository_id);
      const action=args.tool_action;
      if(Object.hasOwn(fields,'tool_action')&&!isRepositoryOnboardingToolAction(action))throw invalid();
      const submit=service.prepareShellOpen(repositoryId,isRepositoryOnboardingToolAction(action)?action:undefined);
      return {
        operation: 'conversation_shell_open', target: `conversation:${repositoryId}`, input: (isRepositoryOnboardingToolAction(action)?{tool_action:action}:{}) as JsonValue,
        execute: async () => ({ status: 200, body: { status: 'opened', ...await submit() } }),
      };
    },
  };
  const shellEnd: OperatorWriteRoute = {
    id: 'conversation_shell_end', path: OPERATOR_CONVERSATION_SHELL_END_ROUTE,
    decode(fields) {
      const args = d.obj(fields, ['repository_id', 'binding'], 'shell');
      const repositoryId = operatorId(args.repository_id);
      const binding = d.match(args.binding, /^binding_[a-f0-9]{64}$/u, 'binding');
      const submit = service.prepareShellEnd(repositoryId, binding);
      return {
        operation: 'conversation_shell_end', target: `conversation:${repositoryId}`, input: { binding },
        execute: async () => { await submit(); return { status: 200, body: { status: 'ended' } }; },
      };
    },
  };

  const writeRoutes = [
    action('conversation_feedback', OPERATOR_CONVERSATION_FEEDBACK_ROUTE),
    action('conversation_focus', OPERATOR_CONVERSATION_FOCUS_ROUTE),
    shellOpen, shellEnd,
  ];

  /** The server matched the inventory, Host and method. The native bridge sends neither browser header. */
  async function handle(input: OperatorRead, route?: OperatorWriteRoute): Promise<void> {
    const { request, response, url } = input;
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
      sendRefusal(request, response, 403, errorBody('origin_not_allowed',
        'Only the native desktop channel can open a conversation.', 'Use the desktop app.'));
      return;
    }
    if (rejectQuery(input, 'A conversation request takes no query parameters.', 'Remove query parameters.')) return;
    const order = ++sequence;
    const admission = await admitOperatorBody({ request, token: options.token });
    if (!admission.ok) {
      const { status, body, close } = admission.reply;
      sendRefusal(request, response, status, body as unknown as OperatorErrorResponseV1, false, close ? { Connection: 'close' } : {});
      return;
    }
    if (response.destroyed) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      if (url.pathname === OPERATOR_CONVERSATION_OBSERVE_PATH) {
        const fields = d.obj(admission.fields, ['repository_id', 'thread_id', 'binding', 'interactive', 'proof'], 'observer');
        if (typeof fields.interactive !== 'boolean') throw invalid();
        const reply = await service.observe(
          operatorId(fields.repository_id), d.match(fields.thread_id, /^thread_[a-f0-9]{32}$/u, 'thread'),
          d.match(fields.binding, /^binding_[a-f0-9]{64}$/u, 'binding'), fields.interactive, fields.proof, controller.signal,
        );
        if (!controller.signal.aborted) sendJson(response, 200, reply);
        return;
      }
      if (route) {
        const { request_id, ...fields } = admission.fields;
        const uuid = parseOperatorRequestId(request_id);
        if (uuid === null || uuid[14] !== '4') throw invalid();
        const operation = route.decode(fields, []);
        const reply = await runOperatorWrite(uuid, operation, options.env);
        sendJson(response, reply.status, reply.body);
        return;
      }
      const closing = url.pathname === OPERATOR_CONVERSATION_CLOSE_PATH;
      const fields = d.obj(admission.fields, closing ? ['repository_id'] : ['repository_id', 'mode'], 'conversation');
      const id = operatorId(fields.repository_id);
      const mode = closing ? null : d.oneOf(fields.mode, CONVERSATION_READ_MODES, 'mode');
      // A slow request body must not reopen a view after a newer read or dismissal.
      if (order < selected) throw new OperatorWriteRefusal(409, 'conversation_stale',
        'A newer conversation request arrived.', 'Use the current view.');
      selected = order;
      if (mode === null) {
        await service.dismiss(id);
        sendJson(response, 200, { status: 'closed' });
      } else {
        const page = await service.read(id, mode, controller.signal);
        if (!controller.signal.aborted) sendJson(response, 200, page);
      }
    } catch (error) {
      const failure = error instanceof OperatorWriteRefusal ? error : invalid();
      if (!response.destroyed) sendRefusal(request, response, failure.status,
        errorBody(failure.code, failure.message, failure.next_action));
    } finally {
      response.off('close', abort);
    }
  }

  return { handle, writeRoutes, close: service.close };
}
