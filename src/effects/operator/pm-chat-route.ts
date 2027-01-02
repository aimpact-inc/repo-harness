import { decodePmApprovalTarget } from '../../core/board/pm-native-approval';
import { decodePmStopTarget, decodePmUnknownDispositionTarget } from '../../core/board/pm-input-result';
import { decodePmGoalInput } from '../../core/board/pm-goal-input';
import { decodePmChatMessage, PM_CHAT_TEXT_MAX_CHARS } from '../../core/board/mailbox';
import type { JsonValue } from '../../core/evidence/types';
import { isRecord } from '../../core/evidence/is-record';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import {
  decodeGoalChange,
  OPERATOR_PM_CHAT_ABORT_ROUTE,
  OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE, OPERATOR_PM_UNKNOWN_STATUS_ROUTE, OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE,
  OPERATOR_PM_CHAT_MESSAGES_ROUTE,
  OPERATOR_PM_THREAD_READ_ROUTE,
  OPERATOR_PM_INPUT_STATUS_ROUTE,
  OPERATOR_PM_APPROVALS_READ_ROUTE,
  OPERATOR_PM_APPROVAL_DECIDE_ROUTE,
  OPERATOR_WHITEBOARD_GOAL_ROUTE,
  PM_CHAT_PROTOCOL,
  WHITEBOARD_CHOICE_KIND,
  WHITEBOARD_GOAL_KIND,
  type WhiteboardGoalV1,
} from '../../core/operator/pm-chat';
import { readBoardText } from '../../core/operator/whiteboard';
import { BoardEditError, goalText, replaceGoal } from '../../core/operator/whiteboard-edit';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { decodeDirectionChoice, OPERATOR_DIRECTION_CHOICE_ROUTE, type DirectionUnavailableReason } from '../../core/operator/direction';
import type { GoalFollowUp } from '../../core/operator/whiteboard-local';
import { DIRECTION_UNAVAILABLE } from './unavailable-responses';
import { boardLines, type WhiteboardStore } from './whiteboard-store';
import { admitOperatorBody, type OperatorWriteRoute } from './write-channel';
import type { OperatorErrorResponseV1 } from './server';
import { OperatorWriteRefusal } from './write-run';
import type { PmSupervisorClient } from './pm-supervisor-client';

type Refusal = { readonly status: number; readonly message: string; readonly next_action: string };
type PmChatRefusalCode = DirectionUnavailableReason | 'goal_changed' | 'goal_invalid' | 'goal_same' | 'goal_private' | 'choice_gone';

export const PM_CHAT_REFUSALS: Readonly<Record<PmChatRefusalCode, Refusal>> = Object.freeze({
  ...DIRECTION_UNAVAILABLE,
  goal_changed: { status: 409, message: 'The goal changed since the page read it.', next_action: 'Read the goal again, then change it.' },
  goal_same: { status: 409, message: 'The goal already says this.', next_action: 'There is nothing to change.' },
  goal_invalid: { status: 422, message: 'The whiteboard cannot hold this goal.', next_action: 'Use at most 8 short lines and 600 characters, without headings or code.' },
  goal_private: { status: 422, message: 'The goal holds a local path, an email address, a secret or a link that can hold one, and the whiteboard is as public as the repository.', next_action: 'Use public HTTPS links without credentials or session parameters.' },
  choice_gone: { status: 409, message: 'This choice is made already.', next_action: 'Read the whiteboard again.' },
});

function refuse(code: PmChatRefusalCode, detail?: string): OperatorWriteRefusal {
  const { status, message, next_action } = PM_CHAT_REFUSALS[code];
  return new OperatorWriteRefusal(status, code, detail === undefined ? message : `${message} ${detail}`, next_action);
}

export interface PmChatRouteInput {
  readonly store: WhiteboardStore;
  /** A missing durable client is unavailable, never a second PM runtime. */
  readonly queue?: PmSupervisorClient;
}

const queueUnavailable = () => new OperatorWriteRefusal(503, 'pm_thread_unavailable', 'The durable PM Thread is not available.', 'Check the project Supervisor.');

export function pmChatWriteRoutes(input: PmChatRouteInput): readonly OperatorWriteRoute[] {
  return [{
    id: 'pm_chat_messages',
    path: OPERATOR_PM_CHAT_MESSAGES_ROUTE,
    decode(fields, params) {
      const message = decodePmChatMessage(fields);
      const id = params[0]!;
      return input.queue?.inputOperation(id, message) ?? {
        operation: 'pm_chat_message', target: `pm_chat:${id}`, input: message as unknown as JsonValue,
        execute: async () => { throw queueUnavailable(); },
      };
    },
  }, {
    id: 'pm_chat_abort',
    path: OPERATOR_PM_CHAT_ABORT_ROUTE,
    decode(fields, params) {
      const id = params[0]!;
      const target = decodePmStopTarget(fields);
      if (!target) throw new Error('pm stop target invalid');
      return input.queue?.stopOperation(id, target) ?? {
        operation: 'pm_input_stop', target: `pm_stop:${id}`, input: target as unknown as JsonValue,
        execute: async () => { throw queueUnavailable(); },
      };
    },
  }, {
    id:'pm_unknown_dispose',path:OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE,
    decode(fields,params){
      const target=decodePmUnknownDispositionTarget(fields),id=params[0]!;
      if(!target)throw new Error('invalid PM unknown disposition');
      return input.queue?.unknownOperation(id,target)??{operation:'pm_unknown_dispose',target:`pm_unknown:${id}`,input:target as unknown as JsonValue,
        execute:async()=>{throw queueUnavailable();}};
    },
  }, {
    id:'pm_approval_decide',path:OPERATOR_PM_APPROVAL_DECIDE_ROUTE,
    decode(fields,params){
      const target=decodePmApprovalTarget(fields);
      if(!target)throw new Error('pm approval target invalid');
      const id=params[0]!;
      if(input.queue)return input.queue.approvalOperation(id,target);
      return {operation:'pm_approval_decide',target:`pm_approval:${id}`,input:target as unknown as JsonValue,
        execute:async()=>{throw new OperatorWriteRefusal(503,'pm_approval_unavailable','Native approval relay is unavailable.','Read the current PM Thread.');}};
    },
  }, {
    id: 'whiteboard_goal',
    path: OPERATOR_WHITEBOARD_GOAL_ROUTE,
    decode(fields, params) {
      const change = decodeGoalChange(fields);
      const id = params[0]!;
      return {
        operation: 'whiteboard_goal', target: `whiteboard:${id}`, input: { repository_id: id, ...change },
        execute: async () => {
          const signal = AbortSignal.timeout(60_000);
          const read = await input.store.open(id, signal);
          if (read.state !== 'ready') throw refuse(read.reason);
          const text = boardLines(read.snapshot.issue.body);
          let current: string;
          try { current = readBoardText(text).goal.sentence; } catch { throw refuse('goal_invalid', 'The whiteboard has a fault. Ask the PM to repair it.'); }
          if (current !== change.before) throw refuse('goal_changed');
          if (current === goalText(change.goal)) throw refuse('goal_same');
          let result;
          try {
            result = await input.store.change(id, text, report => replaceGoal(text, change.goal, report),
              { why: 'The owner edited the goal on the whiteboard page.', decided_by: 'owner', affects: 'The PM compares the entries with the new goal.' }, { goal: true });
          } catch (error) {
            if (error instanceof BoardEditError) throw refuse('goal_invalid', error.message);
            throw error;
          }
          if (!result.ok) throw refuse(result.code === 'changed' ? 'goal_changed' : result.code === 'same' ? 'goal_same' : result.code === 'private' ? 'goal_private' : result.code);
          // The goal is on the board of this machine. GitHub and the PM get it after this answer.
          input.store.send(id);
          const body: WhiteboardGoalV1 = { protocol: PM_CHAT_PROTOCOL, kind: WHITEBOARD_GOAL_KIND, pm_follows: input.queue !== undefined };
          return { status: 200, body: body as unknown as JsonValue };
        },
      };
    },
  }, {
    id: 'whiteboard_choice',
    path: OPERATOR_DIRECTION_CHOICE_ROUTE,
    decode(fields, params) {
      const choice = decodeDirectionChoice(fields);
      const id = params[0]!;
      return {
        operation: 'whiteboard_choice', target: `whiteboard:${id}`, input: { repository_id: id, ...choice },
        execute: async () => {
          let found: boolean;
          try { found = await input.store.choose(id, choice); } catch (error) {
            if (error instanceof BoardEditError) throw refuse('goal_invalid', error.message);
            throw error;
          }
          if (!found) throw refuse('choice_gone');
          input.store.send(id);
          return { status: 200, body: { protocol: PM_CHAT_PROTOCOL, kind: WHITEBOARD_CHOICE_KIND } };
        },
      };
    },
  }];
}

/** Gives the PM a goal of the owner that GitHub has now. An answer that was lost is read back, so the PM gets it once. */
export const goalFollowUp = (queue: PmSupervisorClient) => async (id: string, goal: GoalFollowUp): Promise<boolean> => {
  const source = decodePmGoalInput({ source: 'goal', board_issue: goal.board_issue, report: goal.report, goal_sha256: goal.goal_sha256 });
  if (source === null) return true;
  const operation = queue.goalOperation(id, source);
  try { return (await operation.execute(goal.id)).status === 202; }
  catch { return (await operation.reconcile?.(goal.id).catch(() => null))?.status === 202; }
};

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
  const exactPending = (value: unknown) => {
    if (!isRecord(value)) throw new Error('invalid pending input');
    const {request_id,...fields}=value;
    const id=parseOperatorRequestId(request_id);
    if(!id)throw new Error('invalid request ID');
    const message=decodePmChatMessage(fields);
    if([...message.text].length>PM_CHAT_TEXT_MAX_CHARS)throw new Error('input too long');
    return {id,digest:sha256Prefixed(canonicalize(message as unknown as JsonValue))};
  };
  const before = admission.fields.before_seq ?? null;
  try {
    if (!id) throw new Error('missing project');
    if(statusRoute) expected=exactPending(admission.fields);
    else {
      if(Object.keys(admission.fields).some(field=>field!=='before_seq'&&field!=='include_approvals'&&field!=='pending')
        ||(admission.fields.include_approvals!==undefined&&admission.fields.include_approvals!==true)
        ||(before!==null&&(typeof before!=='number'||!Number.isSafeInteger(before)||before<1)))throw new Error('invalid cursor');
      if(admission.fields.pending!==undefined){
        if(admission.fields.include_approvals!==true)throw new Error('invalid pending view');
        expected=exactPending(admission.fields.pending);
      }
    }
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
    const view = statusRoute
      ? await queue.status(id, expected!.id, expected!.digest, controller.signal)
      : admission.fields.include_approvals === true
        ? await queue.threadWithApprovals(id,before as number|null,controller.signal,expected??undefined)
        : await queue.thread(id,before as number|null,controller.signal);
    if (!controller.signal.aborted) sendJson(response, 200, view as unknown as JsonValue);
  } catch {
    if (!response.destroyed) sendRefusal(request, response, 503, errorBody('pm_thread_unavailable', 'The durable PM Thread could not be read.', 'Check the project Supervisor and try again.'));
  } finally { response.off('close', abort); }
}

/** Both native approval read and write reject browser-origin calls; the native token never enters JSX. */
export function admitPmApprovalChannel(input: OperatorRead): boolean {
  const {request,response}=input;
  if(request.headers.origin!==undefined||request.headers['sec-fetch-site']!==undefined){
    sendRefusal(request,response,403,errorBody('origin_not_allowed','Only the native desktop channel can handle PM Owner decisions.','Use the desktop app.'));return false;
  }
  return true;
}
export async function readPmApprovals(input:OperatorRead,queue:PmSupervisorClient|undefined,token:string):Promise<void>{
  const {request,response,url}=input;
  if(!admitPmApprovalChannel(input)||rejectQuery(input,'PM approvals take no query parameters.','Remove them.'))return;
  const admission=await admitOperatorBody({request,token});
  if(!admission.ok){const {status,body,close}=admission.reply;sendRefusal(request,response,status,body as unknown as OperatorErrorResponseV1,false,close?{Connection:'close'}:{});return;}
  const id=OPERATOR_PM_APPROVALS_READ_ROUTE.exec(url.pathname)?.[1];
  if(!id||Object.keys(admission.fields).length!==0){sendRefusal(request,response,400,errorBody('invalid_body','The PM approvals request is invalid.','Read only the selected project.'));return;}
  if(!queue){sendRefusal(request,response,503,errorBody('pm_approval_unavailable','The PM approval relay is unavailable.','Check the Supervisor.'));return;}
  const controller=new AbortController(), abort=()=>controller.abort();response.once('close',abort);
  try{const receipts=await queue.approvals(id,controller.signal);if(!controller.signal.aborted)sendJson(response,200,receipts as unknown as JsonValue);}
  catch{if(!response.destroyed)sendRefusal(request,response,503,errorBody('pm_approval_unavailable','PM approvals could not be read.','Check the Supervisor and try again.'));}
  finally{response.off('close',abort);}
}

/** Native-only read of exact parked input; status never executes or retries. */
export async function readPmUnknownDisposition(input:OperatorRead,queue:PmSupervisorClient|undefined,token:string):Promise<void>{
  const {request,response,url}=input;
  if(!admitPmApprovalChannel(input)||rejectQuery(input,'PM disposition takes no query parameters.','Remove them.'))return;
  const admission=await admitOperatorBody({request,token});
  if(!admission.ok){const {status,body,close}=admission.reply;sendRefusal(request,response,status,body as unknown as OperatorErrorResponseV1,false,close?{Connection:'close'}:{});return;}
  const status=OPERATOR_PM_UNKNOWN_STATUS_ROUTE.exec(url.pathname),id=status?.[1]??OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE.exec(url.pathname)?.[1];
  const target=status?decodePmUnknownDispositionTarget(admission.fields.target):null;
  const stop=status?null:decodePmStopTarget(admission.fields.target);
  const operationId=status?parseOperatorRequestId(admission.fields.operation_id):null;
  if(!id||Object.keys(admission.fields).sort().join()!==(status?'operation_id,target':'target')
    ||(status?(!target||!operationId):(!stop||stop.expected_attempt_id===null))){
    sendRefusal(request,response,400,errorBody('invalid_body','The exact PM disposition request is invalid.','Read the current PM Thread.'));return;
  }
  if(!queue){sendRefusal(request,response,503,errorBody('pm_thread_unavailable','The durable PM Thread is not available.','Check the Supervisor.'));return;}
  const controller=new AbortController(),abort=()=>controller.abort();response.once('close',abort);
  try{const value=status?await queue.unknownStatus(id,target!,operationId!,controller.signal):await queue.unknownPreview(id,stop!,controller.signal);
    if(!controller.signal.aborted)sendJson(response,200,value as unknown as JsonValue);}
  catch{if(!response.destroyed)sendRefusal(request,response,503,errorBody('pm_thread_unavailable','PM disposition could not be read.','Check the current project Supervisor.'));}
  finally{response.off('close',abort);}
}
