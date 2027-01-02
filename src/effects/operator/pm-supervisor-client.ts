import { decodeLogicalQuestionAnswerReceipt } from '../../core/operator/questions';
import type { LogicalQuestionDecision } from '../../core/board/attention-inbox/ask-question';
import { decodePmApprovalList, decodePmApprovalReceipt, matchesPmApprovalTarget, type PmApprovalReceipt, type PmApprovalTarget } from '../../core/board/pm-native-approval';
import { isRecord } from '../../core/evidence/is-record';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import type { JsonValue } from '../../core/evidence/types';
import { decodePmGoalInput, type PmGoalInput } from '../../core/board/pm-goal-input';
import type { PmChatMessage } from '../../core/board/mailbox';
import { decodePmUnknownDispositionPreview, type PmUnknownDispositionTarget, decodePmInputReceipt, decodePmThreadView, decodePmCutoverPreview, decodePmCutoverReceipt, matchesPmStopTarget, type PmStopTarget, type PmInputReceipt, type PmThreadView } from '../../core/board/pm-input-result';
import { PM_CHAT_PROTOCOL, PM_CHAT_ACCEPTED_KIND } from '../../core/operator/pm-chat';
import { mailboxClientRequestAsync, type MailboxClientResponse } from '../board/mailbox-client';
import { ensureSupervisor, readSupervisorKey } from '../board/supervisor-start';
import { OperatorWriteRefusal, type OperatorWriteOperation } from './write-run';

type Request = (request: Readonly<Record<string, unknown>>, signal?: AbortSignal) => Promise<MailboxClientResponse>;
const accepted = (id: string) => ({ status: 202, body: { protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_ACCEPTED_KIND, turn_id: id } });
const refusal = (error: string): OperatorWriteRefusal | null => {
  // These are explicit service admission refusals, not transport failures or an unknown model outcome.
  switch (error) {
    case 'mail_request_invalid': return new OperatorWriteRefusal(400, error, 'The PM input is invalid.', 'Check the message and retry.');
    case 'pm_input_private': return new OperatorWriteRefusal(422, error, 'The durable request contains a recognized credential.', 'Remove the credential and send the intended request.');
    case 'pm_project_unverified': return new OperatorWriteRefusal(503, error, 'The registered project or PM could not be verified.', 'Verify the project configuration.');
    case 'pm_approval_refused': return new OperatorWriteRefusal(409,error,'This exact native approval is no longer pending.','Read the current approval receipt before making a new decision.');
    case 'pm_cutover_refused': return new OperatorWriteRefusal(409,error,'The exact legacy PM cutover is not ready or changed.','Read a fresh preview. No native process was reclaimed.');
    case 'pm_unknown_disposition_refused': return new OperatorWriteRefusal(409,error,'The parked input changed or no longer permits reconciliation.','Read a fresh preview. The original unknown effect is not retried.');
    case 'pm_input_disposition_refused': return new OperatorWriteRefusal(409, error, 'The exact PM input or attempt no longer permits this stop.', 'Read its current receipt before deciding.');
    case 'pm_input_conflict': return new OperatorWriteRefusal(409, error, 'This request identity already belongs to a different input.', 'Inspect the existing request; do not replay it automatically.');
    case 'supervisor_unavailable_before_request': return new OperatorWriteRefusal(503, error, 'The Supervisor could not be reached before submitting the input.', 'Check the Supervisor and send again.');
    default: return null;
  }
};

/** Native-local client only. The Supervisor key stays inside this transport. */
export function createPmSupervisorClient(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly cliArgv: readonly string[];
  /** Existing protocol fixture seam; production uses the authenticated local mailbox. */
  readonly request?: Request;
}) {
  const request: Request = options.request ?? (async (body, signal) => {
    signal?.throwIfAborted();
    let key: string | null;
    try {
      await ensureSupervisor(options.env, { cliArgv: options.cliArgv, signal });
      key = readSupervisorKey(options.env);
    } catch { return { ok: false, error: 'supervisor_unavailable_before_request' }; }
    if (key === null || signal?.aborted) return { ok: false, error: 'supervisor_unavailable_before_request' };
    return mailboxClientRequestAsync(options.env, key, body);
  });

  async function status(registration: string, id: string, expectedPayload?: string, signal?: AbortSignal): Promise<PmInputReceipt | null> {
    const result = await request({ op: 'pm_input_status', registration_id: registration, request_id: id,
      ...(expectedPayload === undefined ? {} : { expected_payload_sha256: expectedPayload }) }, signal);
    if (!result.ok) throw new Error('pm_status_unavailable');
    if (result.result === null) return null;
    const receipt = decodePmInputReceipt(result.result);
    if (receipt === null || receipt.request_id !== id) throw new Error('pm_status_unverified');
    return receipt;
  }

  async function thread(registration: string, beforeSeq: number | null, signal?: AbortSignal): Promise<PmThreadView> {
    const result = await request({ op: 'pm_thread_view', registration_id: registration, before_seq: beforeSeq }, signal);
    const view = result.ok ? decodePmThreadView(result.result) : null;
    if (!view) throw new Error('pm_thread_unavailable');
    return view;
  }

  async function threadWithApprovals(registration:string,beforeSeq:number|null,signal?:AbortSignal,pending?:{id:string;digest:string}) {
    const result=await request({op:'pm_thread_view',registration_id:registration,before_seq:beforeSeq,include_approvals:true,
      ...(pending?{pending_status:{request_id:pending.id,expected_payload_sha256:pending.digest}}:{})},signal);
    if (!result.ok && result.error === 'pm_project_unverified') throw refusal(result.error);
    const raw=result.ok?result.result:null;
    if(!isRecord(raw)||Object.keys(raw).sort().join()!==(pending?'approvals,pending_receipt,thread':'approvals,thread'))throw new Error('pm_thread_unavailable');
    const thread=decodePmThreadView(raw.thread), approvals=decodePmApprovalList(raw.approvals);
    if(!thread||!approvals||approvals.some(item=>item.repository_id!==thread.repository_id||item.pm_id!==thread.pm_id))throw new Error('pm_thread_unavailable');
    if(!pending)return {thread,approvals};
    const receipt=raw.pending_receipt===null?null:decodePmInputReceipt(raw.pending_receipt);
    if(raw.pending_receipt!==null&&(!receipt||receipt.request_id!==pending.id||receipt.repository_id!==thread.repository_id||receipt.pm_id!==thread.pm_id))throw new Error('pm_pending_unverified');
    return {thread,approvals,pending_receipt:receipt};
  }

  /** Bind both the UUID and actual canonical payload in read-only lost-response reconciliation. */
  function inputOperation(registration: string, message: PmChatMessage): OperatorWriteOperation {
    const expected = sha256Prefixed(canonicalize(message as unknown as JsonValue));
    return {
      operation: 'pm_chat_message', target: `pm_chat:${registration}`, input: message as unknown as JsonValue,
      async execute(id) {
        const result = await request({ op: 'pm_input_accept', registration_id: registration, request_id: id, ...message });
        if (!result.ok) {
          const denied = refusal(result.error);
          if (denied !== null) throw denied;
          // A missing/invalid socket answer cannot prove whether the durable input was accepted.
          throw new Error('pm_admission_unknown');
        }
        const receipt = decodePmInputReceipt(result.result);
        if (!receipt || receipt.request_id !== id) throw new Error('pm_admission_unverified');
        return accepted(receipt.request_id);
      },
      async reconcile(id) {
        const receipt = await status(registration, id, expected);
        return receipt === null ? null : accepted(receipt.request_id);
      },
    };
  }
  /** The canonical board write already settled. The audit request UUID identifies this follow-up; a lost response reads its exact digest. */
  function goalOperation(registration: string, goal: PmGoalInput): OperatorWriteOperation {
    const decoded = decodePmGoalInput(goal);
    if (decoded === null) throw new Error('pm_goal_source_invalid');
    const expected = sha256Prefixed(canonicalize(decoded));
    return {
      operation: 'pm_goal_accept', target: `pm_goal:${registration}`, input: decoded as unknown as JsonValue,
      async execute(id) {
        const result = await request({ op: 'pm_goal_accept', registration_id: registration, request_id: id, ...decoded });
        if (!result.ok) {
          const denied = refusal(result.error);
          if (denied !== null) throw denied;
          throw new Error('pm_goal_admission_unknown');
        }
        const receipt = decodePmInputReceipt(result.result);
        if (!receipt || receipt.request_id !== id) throw new Error('pm_goal_admission_unverified');
        return accepted(receipt.request_id);
      },
      async reconcile(id) {
        const receipt = await status(registration, id, expected);
        return receipt === null ? null : accepted(receipt.request_id);
      },
    };
  }
  async function unknownPreview(registration:string,target:PmStopTarget,signal?:AbortSignal){
    const response=await request({op:'pm_unknown_preview',registration_id:registration,target},signal);
    const preview=response.ok?decodePmUnknownDispositionPreview(response.result):null;
    if(!preview)throw new Error('pm_unknown_preview_unavailable');
    return preview;
  }
  const unknownProof=(raw:unknown,target:PmUnknownDispositionTarget,id:string)=>{
    const receipt=decodePmInputReceipt(raw), decision=receipt?.disposition;
    return receipt&&decision&&matchesPmStopTarget(receipt,target)&&receipt.state==='unknown'&&decision.operation_id===id
      &&decision.kind===target.kind&&decision.effects_reconciled===target.effects_reconciled
      &&decision.recommendation===target.recommendation&&JSON.stringify(decision.evidence)===JSON.stringify(target.evidence)?receipt:null;
  };
  async function unknownStatus(registration:string,target:PmUnknownDispositionTarget,id:string,signal?:AbortSignal){
    const response=await request({op:'pm_unknown_status',registration_id:registration,target,operation_id:id},signal);
    if(!response.ok)throw new Error('pm_unknown_status_unavailable');
    if(response.result===null)return null;
    const receipt=unknownProof(response.result,target,id);
    if(!receipt)throw new Error('pm_unknown_status_unverified');
    return receipt;
  }
  function unknownOperation(registration:string,target:PmUnknownDispositionTarget):OperatorWriteOperation{
    const accepted=(receipt:PmInputReceipt)=>({status:202,body:receipt as unknown as JsonValue});
    return {operation:'pm_unknown_dispose',target:`pm_unknown:${registration}`,input:target as unknown as JsonValue,
      async execute(id){
        const response=await request({op:'pm_unknown_dispose',registration_id:registration,target,operation_id:id});
        if(!response.ok){const denied=refusal(response.error);if(denied)throw denied;throw new Error('pm_unknown_disposition_unknown');}
        const receipt=unknownProof(response.result,target,id);if(!receipt)throw new Error('pm_unknown_disposition_unverified');
        return accepted(receipt);
      },async reconcile(id){const receipt=await unknownStatus(registration,target,id);return receipt?accepted(receipt):null;}};
  }
  function stopOperation(registration: string, target: PmStopTarget): OperatorWriteOperation {
    const proof = (raw: unknown) => {
      const receipt = decodePmInputReceipt(raw);
      return receipt && matchesPmStopTarget(receipt, target) && receipt.stop_requested_at !== null ? receipt : null;
    };
    const acceptedStop = (receipt: PmInputReceipt) => ({ status: 202, body: receipt as unknown as JsonValue });
    return {
      operation: 'pm_input_stop', target: `pm_stop:${registration}`, input: target as unknown as JsonValue,
      async execute() {
        const response = await request({ op: 'pm_input_stop', registration_id: registration, ...target });
        if (!response.ok) {
          const denied = refusal(response.error);
          if (denied !== null) throw denied;
          throw new Error('pm_stop_unknown');
        }
        const receipt = proof(response.result);
        if (!receipt) throw new Error('pm_stop_unverified');
        return acceptedStop(receipt);
      },
      async reconcile() {
        const receipt = proof(await status(registration, target.target_request_id));
        return receipt ? acceptedStop(receipt) : null;
      },
    };
  }
  async function approvals(registration: string, signal?: AbortSignal): Promise<readonly PmApprovalReceipt[]> {
    const response=await request({op:'pm_approval_read',registration_id:registration},signal);
    const receipts=response.ok?decodePmApprovalList(response.result):null;
    if(!receipts)throw new Error('pm_approval_unavailable');
    return receipts;
  }
  async function approvalStatus(registration:string,relayId:string,signal?:AbortSignal):Promise<PmApprovalReceipt|null>{
    const response=await request({op:'pm_approval_read',registration_id:registration,relay_id:relayId},signal);
    if(!response.ok)throw new Error('pm_approval_unavailable');
    if(response.result===null)return null;
    const receipt=decodePmApprovalReceipt(response.result);
    if(!receipt||receipt.relay_id!==relayId)throw new Error('pm_approval_unverified');
    return receipt;
  }
  function approvalOperation(registration:string,target:PmApprovalTarget):OperatorWriteOperation{
    const proof=(value:unknown)=>{const receipt=decodePmApprovalReceipt(value);return receipt&&matchesPmApprovalTarget(receipt,target)&&receipt.decision===target.decision?receipt:null;};
    const acceptedDecision=(receipt:PmApprovalReceipt)=>({status:202,body:receipt as unknown as JsonValue});
    return {operation:'pm_approval_decide',target:`pm_approval:${registration}`,input:target as unknown as JsonValue,
      async execute(){
        const response=await request({op:'pm_approval_decide',registration_id:registration,...target});
        if(!response.ok){const denied=refusal(response.error);if(denied)throw denied;throw new Error('pm_approval_decision_unknown');}
        const receipt=proof(response.result);if(!receipt)throw new Error('pm_approval_decision_unverified');return acceptedDecision(receipt);
      },
      async reconcile(){const receipt=proof(await approvalStatus(registration,target.relay_id));return receipt?acceptedDecision(receipt):null;},
    };
  }
  async function answerQuestion(registration:string,questionId:string,expected_sha256:string,decision:LogicalQuestionDecision) {
    const result=await request({op:'pm_question_answer',registration_id:registration,question_id:questionId,expected_sha256,decision});
    if(!result.ok){
      if(result.error==='pm_question_refused')throw new OperatorWriteRefusal(409,result.error,'The exact question is unavailable or changed.','Read the current question again.');
      const denied=refusal(result.error);if(denied)throw denied;throw new Error('question_answer_unknown');
    }
    const receipt=decodeLogicalQuestionAnswerReceipt(result.result);
    if(receipt.card.question_id!==questionId)throw new Error('question_answer_unverified');
    return receipt;
  }
  async function cutoverPreview(registration:string) {
    const response=await request({op:'pm_cutover_preview',registration_id:registration});
    const preview=response.ok?decodePmCutoverPreview(response.result):null;
    if(!preview)throw new Error('pm_cutover_preview_unavailable');
    return preview;
  }
  function cutoverOperation(registration:string,preview_sha256:string):OperatorWriteOperation {
    const proof=(response:unknown,id:string)=>{
      const receipt=decodePmCutoverReceipt(response);
      return receipt&&receipt.request_id===id&&receipt.preview_sha256===preview_sha256?{status:200,body:receipt as unknown as JsonValue}:null;
    };
    const fields={registration_id:registration,preview_sha256};
    return {operation:'pm_legacy_cutover',target:`pm_cutover:${registration}`,input:{preview_sha256,attest_exited_and_cleared:true},
      async execute(id){
        const response=await request({op:'pm_cutover_attest',...fields,request_id:id,attest_exited_and_cleared:true});
        if(!response.ok){const denied=refusal(response.error);if(denied)throw denied;throw new Error('pm_cutover_unknown');}
        const receipt=proof(response.result,id);if(!receipt)throw new Error('pm_cutover_unverified');return receipt;
      },
      async reconcile(id){
        const response=await request({op:'pm_cutover_status',...fields,request_id:id});
        if(!response.ok)throw new Error('pm_cutover_status_unavailable');
        return proof(response.result,id);
      }};
  }
  return { unknownPreview,unknownStatus,unknownOperation,status, thread, threadWithApprovals, answerQuestion, inputOperation, goalOperation, stopOperation, approvals, approvalStatus, approvalOperation,cutoverPreview,cutoverOperation };

}
export type PmSupervisorClient = ReturnType<typeof createPmSupervisorClient>;
