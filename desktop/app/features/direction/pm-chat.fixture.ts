import { sha256Prefixed } from "@rh/core/evidence/sha256";
import { matchesPmApprovalTarget, type PmApprovalReceipt } from "@rh/core/board/pm-native-approval";
import type { Signal } from "nsh";
import { PM_UNKNOWN_DISPOSITION, type PmUnknownDispositionTarget, matchesPmStopTarget, type PmInputReceipt, type PmInputSettlement, type PmBrainFallback, type PmThreadEntry, type PmThreadView, type PmMailboxRouteStatus } from "@rh/core/board/pm-input-result";
import { PM_CHAT_ACCEPTED_KIND, PM_CHAT_PROTOCOL, WHITEBOARD_GOAL_KIND } from "@rh/core/operator/pm-chat";
import { readBoardText } from "@rh/core/operator/whiteboard";
import { pinNote } from "@rh/core/operator/whiteboard-edit";
import type { OperatorWriteAnswer } from "../../api/write-result";
import type { PmChatPorts } from "./pm-chat-api";

const REPORT = "https://github.com/owner/repo/issues/41#issuecomment-1";
const refused = (code: string): OperatorWriteAnswer<never> => ({ state: "refused", status: 409, error: { code, message: code, next_action: "" } });
const TIME = "2026-12-31T00:00:00.000Z";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

/** A durable queue fixture with FIFO processing and exact request-ID readback after a lost admission response. */
export function fixturePm(board: Signal<string>, goalAccepted = false,
  mailboxRoute: PmMailboxRouteStatus = {state:"logical_active"},
  beforeSend?: (text:string)=>Promise<void>): PmChatPorts {
  let rows: readonly PmThreadEntry[] = [];
  let requestCount = 0;
  let approvals: PmApprovalReceipt[]=[];
  const lostOnce = new Set<string>();
  const first = () => rows.find(({ receipt }) => receipt.state !== "completed" && receipt.state !== "cancelled" && !receipt.disposition) ?? null;
  const update = (row: PmThreadEntry, change: Partial<PmInputReceipt>) => {
    rows = rows.map((each) => each.receipt.seq === row.receipt.seq ? { ...each, receipt: { ...each.receipt, ...change } } : each);
  };
  const view = (before: number | null): PmThreadView => {
    const available = rows.filter(({ receipt }) => before === null || receipt.seq < before);
    const entries = available.slice(-2);
    return { repository_id: "1", pm_id: "pm", thread_id: "main", mailbox_route:mailboxRoute, registered_workers:null, entries, first_unresolved: first()?.receipt ?? null,
      blocked_by_other_identity: false, next_before_seq: available.length > entries.length ? entries[0]!.receipt.seq : null };
  };
  const accepted = (requestId: string) => ({ state: "ok" as const, value: { protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_ACCEPTED_KIND, turn_id: requestId } });
  const finish = (row: PmThreadEntry, reply: string, references: readonly string[],fallback?:PmBrainFallback) => {
    const settlement: PmInputSettlement = { state: "completed", cleanup: "confirmed", reply,
      effects: references.length > 0 ? { kind: "resolved", references } : { kind: "none" }, distillation: { kind: "no_change" },...(fallback?{brain_fallback:fallback}:{}) };
    update(row, { state: "completed", settlement, settled_at: TIME });
  };
  const decisions=new Map<string,{target:PmUnknownDispositionTarget;receipt:PmInputReceipt}>();
  const digest=(row:PmThreadEntry)=>sha256Prefixed(JSON.stringify(row.receipt));
  return {
    requestId: () => id(++requestCount),
    unknownPreview:async target=>{
      const row=first();if(!row||!matchesPmStopTarget(row.receipt,target)||row.receipt.state!=='unknown')return {state:'unavailable',reason:'not_exact_head'};
      if(!['typed','note','work','goal'].includes(row.source??''))return {state:'unavailable',reason:'source_unverified'};
      if(row.receipt.settlement?.state!=='unknown'||row.receipt.settlement.cleanup!=='confirmed')return {state:'unavailable',reason:'cleanup_unverified'};
      return {state:'ready',expected_sha256:digest(row),cleanup_source:'settlement_confirmed'};
    },
    unknownDispose:async(operationId,target)=>{
      const row=first();if(!row||!matchesPmStopTarget(row.receipt,target)||row.receipt.state!=='unknown'||target.expected_sha256!==digest(row)||!target.effects_reconciled)return refused('pm_unknown_disposition_refused');
      update(row,{blocked_reason:null,disposition:{kind:PM_UNKNOWN_DISPOSITION,operation_id:operationId,effects_reconciled:true,evidence:target.evidence,recommendation:target.recommendation,recorded_at:TIME,cleanup_source:'settlement_confirmed'}});
      const receipt=rows.find(item=>item.receipt.seq===row.receipt.seq)!.receipt;
      decisions.set(operationId,{target,receipt});
      // Real commit followed by a lost response; the UI must use status only.
      return {state:'unreachable'};
    },
    unknownStatus:async(operationId,target)=>{const result=decisions.get(operationId);return result&&JSON.stringify(result.target)===JSON.stringify(target)?result.receipt:null;},
    decideApproval: async(_operation,target)=>{
      const receipt=approvals.find(each=>matchesPmApprovalTarget(each,target));
      if(!receipt||receipt.state!=="pending")return refused("pm_approval_refused");
      const answered:PmApprovalReceipt={...receipt,state:"answered",decision:target.decision,decided_at:TIME,answer_seq:4};
      approvals=approvals.map(each=>each.relay_id===receipt.relay_id?answered:each);
      return {state:"ok",value:answered};
    },
    read: async (before, _signal, pending) => {
      // Simulate the ready worker before observing its durable state. These
      // synchronous fixture outcomes do not need two real five-second polls;
      // "wait" and an unanswered native approval still remain running.
      let row = first();
      if (row?.receipt.state === "queued") {
        update(row, { state: "running", attempt_id: id(100 + row.receipt.seq), blocked_reason: null });
        row = first();
      }
      if (row?.receipt.state === "running" && row.receipt.stop_requested_at !== null) {
        update(row, { state: "unknown", blocked_reason: "outcome_unknown", settled_at: TIME,
          settlement: { state: "unknown", reason: "native_outcome_unknown", cleanup: "confirmed" } });
      } else if(row?.receipt.state==="running"&&row.prompt==="permission"){
        if(approvals.length===0)approvals=[{relay_id:id(999),repository_id:"1",pm_id:"pm",input_request_id:row.receipt.request_id,attempt_id:row.receipt.attempt_id!,config_revision:row.receipt.config_revision,
          harness:"fixture",model:"fixture-model",native_seq:3,action_sha256:sha256Prefixed("Read sample.txt"),title:"Fixture approval",details:"Read sample.txt",decisions:["allow_once","reject"],state:"pending",created_at:TIME,decision:null,decided_at:null,answer_seq:null}];
        else if(approvals[0]?.state==="answered")finish(row,"Owner decision answered.",[]);
      } else if (row?.receipt.state === "running" && row.prompt?.startsWith("Pin: ")) {
        const [text, when] = row.prompt.slice(5).split(" when ") as [string, string];
        board.set(pinNote(board(), { on: row.quotes[0] ?? null, text, when }));
        finish(row, "Pinned.", [REPORT]);
      } else if (row?.receipt.state === "running" && row.prompt === "retired fixture") {
        const receipt: PmInputReceipt = {...row.receipt, state:"completed", settled_at:TIME,
          settlement:{state:"completed",reply:null,retired_at:"2027-04-02T00:00:00.000Z",cleanup:"confirmed",
            effects:{kind:"none"},distillation:{kind:"verified",references:[REPORT]}}};
        rows=rows.map(each=>each.receipt.seq===row.receipt.seq?{...each,prompt:null,receipt}:each);
      } else if (row?.receipt.state === "running" && row.prompt === "dispatch") {
        finish(row, "An agent works on the pinned notes.", ["https://github.com/owner/repo/issues/7", "https://github.com/owner/repo/issues/7#issuecomment-1", "https://github.com/owner/repo/issues/7#issuecomment-2", "https://github.com/owner/repo/pull/12", "https://github.com/another/project/issues/41", "question:q1"],{from:{harness:"claude",model:"haiku"},to:{harness:"pi",model:"fixture/model"},reason:"preferred_unavailable"});
      } else if (row?.receipt.state === "running" && row.prompt === "effect unknown") {
        update(row,{state:"unknown",blocked_reason:"outcome_unknown",settled_at:TIME,
          settlement:{state:"unknown",reason:"project_effect_unknown",cleanup:"confirmed"}});
      } else if (row?.receipt.state === "running" && row.prompt === "unknown") {
        update(row, { state: "unknown", blocked_reason: "outcome_unknown", settled_at: TIME,
          settlement: { state: "unknown", reason: "distillation_unverified", cleanup: "confirmed", brain_fallback:{from:{harness:"claude",model:"haiku"},to:{harness:"pi",model:"fixture/model"},reason:"preferred_unavailable"}, pending: { reply: "Partial answer.", effects: { kind: "resolved", references: [REPORT] }, distillation_refs: [] } } });
      } else if (row?.receipt.state === "running" && row.prompt !== "wait") {
        board.set(board().replace("P2 · [PM discretion]", "P2 · [PM asks first]"));
        finish(row, "**P8** now says that the PM asks first.", [REPORT]);
      }
      const exact=pending?rows.find(({receipt})=>receipt.request_id===pending.id):null;
      const pending_receipt=exact&&pending&&exact.prompt===pending.text&&JSON.stringify(exact.quotes)===JSON.stringify(pending.quotes)?exact.receipt:null;
      return {thread:view(before),approvals:[...approvals],...(pending?{pending_receipt}:{})};
    },
    send: async (requestId, text, quotes) => {
      if(beforeSend)await beforeSend(text);
      if (text === "refuse") return refused("pm_input_private");
      if (text === "retry id" && !lostOnce.has(requestId)) { lostOnce.add(requestId); return { state: "unreachable" }; }
      const existing = rows.find(({ receipt }) => receipt.request_id === requestId);
      if (existing) return existing.prompt === text && JSON.stringify(existing.quotes) === JSON.stringify(quotes)
        ? accepted(requestId) : refused("pm_input_conflict");
      const seq = rows.length + 1;
      rows = [...rows, { receipt: { seq, repository_id: "1", pm_id: "pm", request_id: requestId, state: "queued", attempt_id: null,
        config_revision: `sha256:${"0".repeat(64)}`, blocked_reason: first()?.receipt.state==="unknown"?"earlier_outcome_unknown":null, settlement: null, settled_at: null, stop_requested_at: null }, created_at: TIME, source: 'typed', worker_thread_id:null, prompt: text === "collision" ? "different payload" : text, quotes }];
      if (text === "collision" || text === "lost response") return { state: "unreachable" };
      return accepted(requestId);
    },
    stop: async (_operationId, target) => {
      const row = rows.find(({ receipt }) => matchesPmStopTarget(receipt, target));
      if (!row || !["queued", "running", "deferred"].includes(row.receipt.state)) return refused("pm_input_disposition_refused");
      if (row.receipt.state === "running") update(row, { stop_requested_at: TIME });
      else update(row, { state: "cancelled", stop_requested_at: TIME, settled_at: TIME,
        settlement: { state: "cancelled", cleanup: "confirmed", reason: "owner_cancelled_before_submission" } });
      return { state: "ok", value: rows.find(each => each.receipt.seq === row.receipt.seq)!.receipt };
    },
    changeGoal: async (before, goal) => {
      const old = readBoardText(board()).goal.sentence;
      if (before !== old) return refused("goal_changed");
      board.set(board().replace(old, goal));
      return { state: "ok", value: { protocol: PM_CHAT_PROTOCOL, kind: WHITEBOARD_GOAL_KIND, report: REPORT, pm_accepted: goalAccepted } };
    },
  };
}
