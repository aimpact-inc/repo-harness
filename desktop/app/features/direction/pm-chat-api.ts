import { decodePmAttachments, type PmAttachment } from "@rh/core/board/pm-attachment";
import { decodePmApprovalList, decodePmApprovalReceipt, matchesPmApprovalTarget, type PmApprovalDecision, type PmApprovalReceipt, type PmApprovalTarget } from "@rh/core/board/pm-native-approval";
import { PM_CHAT_MAX_QUOTES, PM_CHAT_TEXT_MAX_CHARS } from "@rh/core/board/mailbox";
import { batch, signal, untracked, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { decodePmUnknownDispositionPreview, decodePmUnknownDispositionTarget, PM_UNKNOWN_DISPOSITION, type PmUnknownDispositionPreview, type PmUnknownDispositionTarget, decodePmInputReceipt, decodePmThreadView, matchesPmStopTarget, type PmStopTarget, type PmInputReceipt, type PmThreadView } from "@rh/core/board/pm-input-result";
import {
  decodePmChatAccepted,
  decodeWhiteboardGoal,
  pmChatPath,
  whiteboardGoalPath,
  type PmChatAcceptedV1,
  type WhiteboardGoalV1,
} from "@rh/core/operator/pm-chat";
import { postDecodedWrite, type OperatorWriteAnswer, type OperatorWriteFailure } from "../../api/write-result";

import { admissionUncertain, type PendingAdmission } from "./pm-chat-admission";

import { nextPmDisplayPoll, type PmDisplayPoll } from "./pm-chat-poll";

/** The calls of the chat; tests give their own. */
export interface PmChatPorts {
  /** Null when the conversation cannot be read now. */
  readonly read: (before: number | null, signal: AbortSignal, pending: PendingAdmission | null) => Promise<{thread:PmThreadView;approvals:readonly PmApprovalReceipt[];pending_receipt?:PmInputReceipt|null} | null>;
  readonly unknownPreview:(target:PmStopTarget)=>Promise<PmUnknownDispositionPreview|null>;
  readonly unknownDispose:(operationId:string,target:PmUnknownDispositionTarget)=>Promise<OperatorWriteAnswer<PmInputReceipt>>;
  readonly unknownStatus:(operationId:string,target:PmUnknownDispositionTarget)=>Promise<PmInputReceipt|null>;
  readonly decideApproval: (operationId: string, target: PmApprovalTarget) => Promise<OperatorWriteAnswer<PmApprovalReceipt>>;
  readonly requestId: () => string;
  readonly send: (requestId: string, text: string, quotes: readonly string[], attachments?: readonly PmAttachment[]) => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly stop: (operationId: string, target: PmStopTarget) => Promise<OperatorWriteAnswer<PmInputReceipt>>;
  readonly changeGoal: (before: string, goal: string) => Promise<OperatorWriteAnswer<WhiteboardGoalV1>>;
}

export function pmChatPorts(_origin: string, repositoryId: string): PmChatPorts {
  const path = pmChatPath(repositoryId);
  return {
    read: async (before, abort, pending) => {
      // The native token stays in Rust. This read is not a write admission and carries no request UUID.
      if (abort.aborted) return null;
      const reply = await OperatorHost.postWrite(`${path}/read`, JSON.stringify({include_approvals:true,...(before===null?{}:{before_seq:before}),...(pending?{pending:{request_id:pending.id,text:pending.text,quotes:pending.quotes,...(pending.attachments?{attachments:pending.attachments}:{})}}:{})}));
      if(reply.status!==200||abort.aborted)return null;
      const raw=JSON.parse(reply.body);
      if(typeof raw!=='object'||raw===null||Object.keys(raw).sort().join()!==(pending?'approvals,pending_receipt,thread':'approvals,thread'))return null;
      const thread=decodePmThreadView(raw.thread), approvals=decodePmApprovalList(raw.approvals);
      if(!thread||!approvals||approvals.some(item=>item.repository_id!==thread.repository_id||item.pm_id!==thread.pm_id))return null;
      if(!pending)return {thread,approvals};
      const receipt=raw.pending_receipt===null?null:decodePmInputReceipt(raw.pending_receipt);
      if(raw.pending_receipt!==null&&(!receipt||receipt.request_id!==pending.id||receipt.repository_id!==thread.repository_id||receipt.pm_id!==thread.pm_id))return null;
      return {thread,approvals,pending_receipt:receipt};
    },
    unknownPreview:async target=>{
      const reply=await OperatorHost.postWrite(`${path}/disposition-preview`,JSON.stringify({target}));
      return reply.status===200?decodePmUnknownDispositionPreview(JSON.parse(reply.body)):null;
    },
    unknownDispose:(id,target)=>postDecodedWrite(`${path}/disposition`,{...target},raw=>{
      const receipt=decodePmInputReceipt(raw);if(!receipt||!matchesUnknownDecision(receipt,id,target))throw Error('pm_unknown_disposition_unverified');return receipt;
    },id),
    unknownStatus:async(id,target)=>{
      const reply=await OperatorHost.postWrite(`${path}/disposition-status`,JSON.stringify({operation_id:id,target}));
      if(reply.status!==200)return null;
      const receipt=decodePmInputReceipt(JSON.parse(reply.body));return receipt&&matchesUnknownDecision(receipt,id,target)?receipt:null;
    },
    decideApproval: (operationId,target)=>postDecodedWrite(`${path}/approval`,{...target},raw=>{
      const receipt=decodePmApprovalReceipt(raw);
      if(!receipt||!matchesPmApprovalTarget(receipt,target)||receipt.decision!==target.decision)throw new Error('pm_approval_unverified');
      return receipt;
    },operationId),
    requestId: () => OperatorHost.randomUuid(),
    send: (requestId, text, quotes, attachments) => postDecodedWrite(`${path}/messages`, { text, quotes, ...(attachments?.length?{attachments}:{}) }, decodePmChatAccepted, requestId),
    stop: (operationId, target) => postDecodedWrite(`${path}/abort`, { ...target }, raw => {
      const receipt = decodePmInputReceipt(raw);
      if (!receipt || !matchesPmStopTarget(receipt, target) || receipt.stop_requested_at === null) throw new Error('pm_stop_unverified');
      return receipt;
    }, operationId),
    changeGoal: (before, goal) => postDecodedWrite(whiteboardGoalPath(repositoryId), { before, goal }, decodeWhiteboardGoal),
  };
}

interface PendingDisposition {
  readonly id:string;
  readonly target:PmUnknownDispositionTarget;
  readonly repository_id:string;
  readonly pm_id:string;
}
function matchesUnknownDecision(receipt:PmInputReceipt,id:string,target:PmUnknownDispositionTarget):boolean {
  const decision=receipt.disposition;
  return receipt.state==='unknown'&&matchesPmStopTarget(receipt,target)&&decision?.operation_id===id&&decision.kind===target.kind
    &&decision.recommendation===target.recommendation&&decision.effects_reconciled===true&&JSON.stringify(decision.evidence)===JSON.stringify(target.evidence);
}
const stopTarget=(receipt:PmInputReceipt):PmStopTarget=>({target_request_id:receipt.request_id,expected_seq:receipt.seq,expected_config_revision:receipt.config_revision,expected_attempt_id:receipt.attempt_id});
export interface GoalDraft {
  readonly from: string;
  readonly text: string;
}

export interface PmChat {
  readonly repositoryId: string | null;
  /** The last conversation that was read. */
  readonly view: Accessor<PmThreadView | null>;
  readonly approvals: Accessor<readonly PmApprovalReceipt[]>;
  readonly approvalsUnread: Accessor<boolean>;
  /** Time the most recent fresh display observation arrived; null when unavailable. */
  readonly observedAt: Accessor<number | null>;
  readonly refresh: () => void;
  readonly pendingApproval: Accessor<Readonly<Record<string,{readonly target:PmApprovalTarget;readonly operationId:string}>>>;
  readonly decideApproval: (receipt:PmApprovalReceipt,decision:PmApprovalDecision)=>Promise<boolean>;
  readonly before: Accessor<number | null>;
  readonly pending: Accessor<PendingAdmission | null>;
  readonly unread: Accessor<boolean>;
  readonly draft: Accessor<string>;
  readonly attachments: Accessor<readonly PmAttachment[]>;
  readonly setAttachments: (files:readonly PmAttachment[])=>boolean;
  readonly message: ()=>string;
  /** The entries that the next message points at. */
  readonly quotes: Accessor<readonly string[]>;
  /** A local HTTP request or goal write is on its way, not a running PM attempt. */
  readonly busy: Accessor<boolean>;
  readonly failure: Accessor<OperatorWriteFailure | null>;
  /** The goal in work, with the text that it started from; null when nobody edits it. */
  readonly goalDraft: Accessor<GoalDraft | null>;
  /** Null before a save. True when a PM compares the entries with the saved goal. */
  readonly goalFollowUp: Accessor<boolean | null>;
  readonly setDraft: (text: string) => void;
  readonly offerDraft: (text: string) => boolean;
  /** An empty message points at the last pressed box. A begun message collects every pressed box. */
  readonly quote: (id: string) => void;
  readonly unquote: (id: string) => void;
  readonly clearQuotes: () => void;
  readonly send: () => Promise<boolean>;
  /** Explicit repair request uses the same durable admission and never consumes a separate draft. */
  readonly sendRepair: (text: string) => Promise<boolean>;
  readonly pendingDisposition:Accessor<PendingDisposition|null>;
  readonly previewUnknown:(receipt:PmInputReceipt)=>Promise<PmUnknownDispositionPreview|null>;
  readonly disposeUnknown:(receipt:PmInputReceipt,preview:Extract<PmUnknownDispositionPreview,{state:'ready'}>,evidence:readonly string[],recommendation:string,attested:boolean)=>Promise<boolean>;
  readonly checkDisposition:()=>Promise<boolean>;
  readonly stop: (receipt: PmInputReceipt) => Promise<boolean>;
  readonly older: () => void;
  readonly latest: () => void;
  readonly editGoal: (draft: GoalDraft | null) => void;
  /** `shown` is the goal that the page shows, so the reader never replaces a text that they did not see. */
  readonly saveGoal: (shown: string) => Promise<boolean>;
  /** Reads the conversation until its end is called, often while the PM answers. */
  readonly start: () => () => void;
}

/** What the reader wrote stays when they look at another page and come back. */
const drafts = new Map<string, { readonly draft: string; readonly quotes: readonly string[]; readonly attachments: readonly PmAttachment[]; readonly goal: GoalDraft | null; readonly goalFollowUp: boolean | null; readonly pending: PendingAdmission | null; readonly disposition:PendingDisposition|null }>();

const reportsOf = (view: PmThreadView) => view.entries.flatMap(({ receipt }) => {
  const result = receipt.settlement;
  if (result?.state === "completed") return [...(result.effects.kind === "resolved" ? result.effects.references : []), ...(result.distillation.kind === "verified" ? result.distillation.references : [])];
  if (result?.state === "unknown" && result.pending) return [...(result.pending.effects.kind === "resolved" ? result.pending.effects.references : []), ...result.pending.distillation_refs];
  return [];
});

export function createPmChat(key: string, ports: PmChatPorts, onBoardChanged: () => void, repositoryId: string | null = null): PmChat {
  const kept = drafts.get(key);
  const view = signal<PmThreadView | null>(null);
  const before = signal<number | null>(null);
  const pending = signal<PendingAdmission | null>(kept?.pending ?? null);
  const pendingDisposition=signal<PendingDisposition|null>(kept?.disposition??null);
  const unread = signal(false);
  const approvals = signal<readonly PmApprovalReceipt[]>([]);
  const approvalsUnread = signal(true);
  const observedAt = signal<number | null>(null);
  let poll: PmDisplayPoll | null = null;
  let hasObservation = false;
  const pendingApproval=signal<Readonly<Record<string,{readonly target:PmApprovalTarget;readonly operationId:string}>>>({});
  const clearApproval=(relayId:string)=>{const next={...untracked(()=>pendingApproval())};delete next[relayId];pendingApproval.set(next);};
  const draft = signal(kept?.draft ?? "");
  const attachments=signal<readonly PmAttachment[]>(kept?.attachments??[]);
  const message=()=>pmChatText(draft())+(attachments().length?`${draft().trim()?"\n\n":""}Attachments: ${attachments().map(file=>JSON.stringify(file.name)).join(", ")}`:"");
  const quotes = signal<readonly string[]>(kept?.quotes ?? []);
  const goalDraft = signal<GoalDraft | null>(kept?.goal ?? null);
  const goalFollowUp = signal<boolean | null>(kept?.goalFollowUp ?? null);
  const busy = signal(false);
  const failure = signal<OperatorWriteFailure | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | null = null;
  let ended = false;
  const stopIds = new Map<string, string>();
  let failedStop: PmStopTarget | null = null;

  const keep = () => { if (!ended) drafts.set(key, untracked(() => ({ draft: draft(), quotes: quotes(), attachments: attachments(), goal: goalDraft(), goalFollowUp: goalFollowUp(), pending: pending(), disposition:pendingDisposition() }))); };
  const acknowledge = () => {
    const preserve=pending()?.preserveDraft===true;
    pending.set(null);
    if(!preserve){draft.set("");quotes.set([]);attachments.set([]);}
    failure.set(null);
  };

  const read = async () => {
    clearTimeout(timer);
    reading?.abort();
    const own = new AbortController();
    reading = own;
    const waiting = untracked(() => pending());
    const joined = await ports.read(untracked(() => before()), own.signal, waiting).catch(() => null);
    const next=joined?.thread??null;
    const requests=joined?.approvals??null;
    if (own.signal.aborted || ended) return;
    const last = untracked(() => view());
    const changed = JSON.stringify(next) !== JSON.stringify(last)
      || JSON.stringify(requests) !== JSON.stringify(untracked(() => approvals()));
    batch(() => {
      unread.set(next === null);
      approvalsUnread.set(requests===null);
      if(requests!==null){
        approvals.set(requests);
        for(const receipt of requests)if(receipt.state!=='pending')clearApproval(receipt.relay_id);
      } else approvals.set([]);
      if (next === null || JSON.stringify(next) !== JSON.stringify(last)) view.set(next);
      observedAt.set(next === null ? null : Date.now());
      const stop = failedStop;
      if (stop !== null && next !== null) {
        const receipts = [...next.entries.map(row => row.receipt), ...(next.first_unresolved === null ? [] : [next.first_unresolved])];
        if (receipts.some(receipt => matchesPmStopTarget(receipt, stop) && receipt.stop_requested_at !== null)) {
          stopIds.delete(JSON.stringify(stop));
          failedStop = null;
          failure.set(null);
        }
      }
    });
    keep();
    if (next !== null) {
      const known = last === null ? null : new Set(reportsOf(last));
      if (hasObservation && (known === null || reportsOf(next).some(report => !known.has(report)))) onBoardChanged();
      hasObservation = true;
    }
    const confirmed = joined?.pending_receipt??null;
    if (own.signal.aborted || ended) return;
    // The joined read verifies both UUID and canonical request digest. A Thread row (even the earliest) can be a collision.
    if (waiting !== null && confirmed?.request_id === waiting.id && untracked(() => pending()) === waiting) {
      batch(acknowledge);
      keep();
    }
    const urgent = untracked(() => pending()) !== null || requests?.some(approval=>approval.state==="pending"||approval.state==="deciding");
    const active = next !== null && (next.first_unresolved?.state === "running" || next.first_unresolved?.state === "queued");
    poll = nextPmDisplayPoll(poll, urgent ? "urgent" : next === null ? "unavailable" : active ? "active" : "quiet", next !== null && changed);
    timer = setTimeout(() => void read(), poll.delay);
  };

  /** One write at a time. What the reader wrote goes only after the service took it. */
  const write = async <T,>(call: () => Promise<OperatorWriteAnswer<T>>, taken: (value: T) => void, refused?: (failure: OperatorWriteFailure) => void): Promise<boolean> => {
    if (untracked(() => busy())) return false;
    failedStop = null;
    batch(() => {
      busy.set(true);
      failure.set(null);
    });
    const answer = await call().catch((): OperatorWriteAnswer<T> => ({ state: "unreachable" }));
    if (ended) return false;
    batch(() => {
      busy.set(false);
      if (answer.state === "ok") taken(answer.value);
      else { failure.set(answer); refused?.(answer); }
    });
    keep();
    if (!ended) {poll=null;void read();}
    return answer.state === "ok";
  };

  const set = (change: () => void) => {
    batch(change);
    keep();
  };

  const currentUnknown=(receipt:PmInputReceipt)=>{
    const current=untracked(()=>view()),head=current?.first_unresolved;
    return !ended&&!untracked(()=>unread()||approvalsUnread())&&!!head&&!current?.blocked_by_other_identity&&head.state==='unknown'&&!head.disposition
      &&head.repository_id===receipt.repository_id&&head.pm_id===receipt.pm_id&&matchesPmStopTarget(head,stopTarget(receipt));
  };
  const proveDisposition=(receipt:PmInputReceipt,own:PendingDisposition)=>receipt.repository_id===own.repository_id&&receipt.pm_id===own.pm_id&&matchesUnknownDecision(receipt,own.id,own.target);
  const send = async (repair?:string):Promise<boolean> => {
      if (ended || untracked(() => busy())) return false;
      let request = untracked(() => pending());
      if(repair!==undefined && request!==null)return false;
      if (request === null) {
        if (untracked(() => unread() || view() === null)) return false;
        const text = repair===undefined?untracked(message):pmChatText(repair);
        if (text === "" || pmChatTooLong(text)) return false;
        try { request = { id: ports.requestId(), text, quotes: repair===undefined?[...untracked(() => quotes())]:[], ...(repair!==undefined?{preserveDraft:true as const}:untracked(()=>attachments().length)?{attachments:[...untracked(attachments)]}:{}) }; }
        catch { failure.set({ state: "unreachable" }); return false; }
        set(() => pending.set(request));
      }
      const own = request;
      return write(async () => {
        const answer = await ports.send(own.id, own.text, own.quotes, own.attachments);
        return answer.state === "ok" && answer.value.turn_id !== own.id ? { state: "unreadable" } as const : answer;
      }, () => {
        if (untracked(() => pending()?.id) === own.id) acknowledge();
        before.set(null);
      }, (why) => {
        // Only explicit pre-admission refusals permit a new identity. Keep the exact original input on uncertainty.
        if (untracked(() => pending()?.id) !== own.id) { failure.set(null); return; }
        if (!admissionUncertain(why)) pending.set(null);
      });
  };

  return {
    repositoryId, view, approvals, approvalsUnread, observedAt, refresh: () => { poll = null; void read(); }, pendingApproval, before, pending, unread, draft, quotes, attachments, message, busy, failure, goalDraft, goalFollowUp,
    setAttachments: files=>{
      if(ended||untracked(()=>pending()||busy()))return false;
      try{const validated=decodePmAttachments(files);set(()=>attachments.set(validated));return true;}catch{return false;}
    },
    setDraft: (text) => { if (!untracked(() => pending() || busy())) set(() => draft.set(text)); },
    offerDraft: (text) => {
      if (ended || !text.trim() || untracked(() => pending() || busy() || draft().trim() || quotes().length || attachments().length || goalDraft() || pendingDisposition())) return false;
      set(() => draft.set(text));
      return true;
    },
    quote: (id) => set(() => {
      if (untracked(() => pending() || busy())) return;
      const [now, text] = untracked(() => [quotes(), draft()] as const);
      if (now.includes(id)) return;
      quotes.set(text.trim() === "" ? [id] : [...now, id].slice(-PM_CHAT_MAX_QUOTES));
    }),
    unquote: (id) => { if (!untracked(() => pending() || busy())) set(() => quotes.set(untracked(() => quotes()).filter((each) => each !== id))); },
    clearQuotes: () => { if (!untracked(() => pending() || busy())) set(() => quotes.set([])); },
    send: () => send(), sendRepair: (text) => send(text),
    decideApproval: async (receipt,decision)=>{
      if(untracked(()=>busy()||approvalsUnread())||receipt.state!=="pending"||!receipt.decisions.includes(decision))return false;
      const target:PmApprovalTarget={relay_id:receipt.relay_id,attempt_id:receipt.attempt_id,native_seq:receipt.native_seq,action_sha256:receipt.action_sha256,decision};
      const current=untracked(()=>approvals()).find(each=>matchesPmApprovalTarget(each,target)&&each.state==="pending");
      if(!current)return false;
      let request=untracked(()=>pendingApproval())[target.relay_id];
      if(request&&request.target.decision!==decision)return false;
      if(!request){
        try{request={target,operationId:ports.requestId()};}catch{failure.set({state:"unreachable"});return false;}
        pendingApproval.set({...untracked(()=>pendingApproval()),[target.relay_id]:request});
      }
      const own=request;
      return write(()=>ports.decideApproval(own.operationId,own.target),receipt=>{approvals.set(untracked(()=>approvals()).map(each=>each.relay_id===receipt.relay_id?receipt:each));clearApproval(target.relay_id);},why=>{
        if(!admissionUncertain(why)||why.state==="refused"&&why.error.code==="pm_approval_refused")clearApproval(target.relay_id);
      });
    },
    pendingDisposition,
    previewUnknown:async receipt=>{
      if(!currentUnknown(receipt)||receipt.attempt_id===null||untracked(()=>busy()||pendingDisposition()))return null;
      const preview=await ports.unknownPreview(stopTarget(receipt)).catch(()=>null);
      return currentUnknown(receipt)?preview:null;
    },
    disposeUnknown:async(receipt,preview,evidence,recommendation,attested)=>{
      if(!attested||!currentUnknown(receipt)||untracked(()=>busy()||pendingDisposition()))return false;
      const target=decodePmUnknownDispositionTarget({...stopTarget(receipt),expected_sha256:preview.expected_sha256,
        kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence,recommendation});
      if(!target)return false;
      let id:string;try{id=ports.requestId();}catch{failure.set({state:'unreachable'});return false;}
      const own:PendingDisposition={id,target,repository_id:receipt.repository_id,pm_id:receipt.pm_id};
      set(()=>pendingDisposition.set(own));
      return write(async()=>{const answer=await ports.unknownDispose(id,target);return answer.state==='ok'&&!proveDisposition(answer.value,own)?{state:'unreadable'} as const:answer;},()=>pendingDisposition.set(null),why=>{
        // Only an explicit refusal known not to have applied the decision can reopen the form.
        if(!admissionUncertain(why)||why.state==='refused'&&why.error.code==='pm_unknown_disposition_refused')pendingDisposition.set(null);
      });
    },
    checkDisposition:async()=>{
      const own=untracked(()=>pendingDisposition()),current=untracked(()=>view());
      if(!own||!current||untracked(()=>busy()||unread())||current.repository_id!==own.repository_id||current.pm_id!==own.pm_id)return false;
      // This is a read, not a retry. Null is still unknown and preserves the original UUID.
      return write(async()=>{const receipt=await ports.unknownStatus(own.id,own.target);return receipt&&proveDisposition(receipt,own)?{state:'ok',value:receipt}:{state:'unreadable'};},()=>pendingDisposition.set(null));
    },
    stop: async (receipt) => {
      if (untracked(() => busy() || unread()) || receipt.stop_requested_at !== null
        || !["queued", "running", "deferred"].includes(receipt.state)) return false;
      const target: PmStopTarget = { target_request_id: receipt.request_id, expected_seq: receipt.seq,
        expected_config_revision: receipt.config_revision, expected_attempt_id: receipt.attempt_id };
      const current = untracked(() => view());
      const observed = current?.first_unresolved && matchesPmStopTarget(current.first_unresolved, target)
        ? current.first_unresolved : current?.entries.find(row => matchesPmStopTarget(row.receipt, target))?.receipt;
      if (!observed || observed.stop_requested_at !== null || observed.state !== receipt.state) return false;
      const key = JSON.stringify(target);
      let id = stopIds.get(key);
      if (id === undefined) {
        try { id = ports.requestId(); } catch { failure.set({ state: "unreachable" }); return false; }
        stopIds.set(key, id);
      }
      const own = id;
      return write(() => ports.stop(own, target), () => { stopIds.delete(key); }, why => {
        failedStop = target;
        if (!admissionUncertain(why) || why.state === "refused" && why.error.code === "pm_input_disposition_refused") stopIds.delete(key);
      });
    },
    older: () => {
      const cursor = untracked(() => view()?.next_before_seq ?? null);
      if (cursor !== null) { before.set(cursor); poll=null; void read(); }
    },
    latest: () => { before.set(null); poll=null; void read(); },
    editGoal: (next) => set(() => {
      if (next !== null && untracked(() => goalDraft()) === null) goalFollowUp.set(null);
      goalDraft.set(next);
      if (next === null) failure.set(null);
    }),
    saveGoal: async (shown) => {
      const goal = pmChatText(untracked(() => goalDraft())?.text ?? "");
      if (goal === "") return false;
      const saved = await write(() => ports.changeGoal(shown, goal), (value) => {
        goalDraft.set(null);
        goalFollowUp.set(value.pm_follows);
      });
      // A refusal can mean that the page shows an old goal.
      onBoardChanged();
      return saved;
    },
    start: () => {
      ended = false;
      poll = null;
      void read();
      return () => {
        ended = true;
        clearTimeout(timer);
        reading?.abort();
      };
    },
  };
}

export const pmChatText = (draft: string) => draft.replace(/\r\n?/gu, "\n").trim();
export const pmChatTooLong = (draft: string) => [...pmChatText(draft)].length > PM_CHAT_TEXT_MAX_CHARS;
