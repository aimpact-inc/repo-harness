import { decodePmApprovalList, decodePmApprovalReceipt, matchesPmApprovalTarget, type PmApprovalDecision, type PmApprovalReceipt, type PmApprovalTarget } from "@rh/core/board/pm-native-approval";
import { PM_CHAT_MAX_QUOTES, PM_CHAT_TEXT_MAX_CHARS } from "@rh/core/board/mailbox";
import { batch, signal, untracked, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { decodePmInputReceipt, decodePmThreadView, matchesPmStopTarget, type PmStopTarget, type PmInputReceipt, type PmThreadView } from "@rh/core/board/pm-input-result";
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
  readonly read: (before: number | null, signal: AbortSignal) => Promise<{thread:PmThreadView;approvals:readonly PmApprovalReceipt[]} | null>;
  /** Verifies the exact immutable pending payload; a Thread row UUID alone cannot establish this. */
  readonly verifyPending: (request: PendingAdmission, signal: AbortSignal) => Promise<PmInputReceipt | null>;
  readonly decideApproval: (operationId: string, target: PmApprovalTarget) => Promise<OperatorWriteAnswer<PmApprovalReceipt>>;
  readonly requestId: () => string;
  readonly send: (requestId: string, text: string, quotes: readonly string[]) => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly stop: (operationId: string, target: PmStopTarget) => Promise<OperatorWriteAnswer<PmInputReceipt>>;
  readonly changeGoal: (before: string, goal: string) => Promise<OperatorWriteAnswer<WhiteboardGoalV1>>;
}

export function pmChatPorts(_origin: string, repositoryId: string): PmChatPorts {
  const path = pmChatPath(repositoryId);
  return {
    read: async (before, abort) => {
      // The native token stays in Rust. This read is not a write admission and carries no request UUID.
      if (abort.aborted) return null;
      const reply = await OperatorHost.postWrite(`${path}/read`, JSON.stringify({include_approvals:true,...(before===null?{}:{before_seq:before})}));
      if(reply.status!==200||abort.aborted)return null;
      const raw=JSON.parse(reply.body);
      if(typeof raw!=='object'||raw===null||Object.keys(raw).sort().join()!=='approvals,thread')return null;
      const thread=decodePmThreadView(raw.thread), approvals=decodePmApprovalList(raw.approvals);
      return thread&&approvals&&approvals.every(item=>item.repository_id===thread.repository_id&&item.pm_id===thread.pm_id)?{thread,approvals}:null;
    },
    verifyPending: async (request, abort) => {
      if (abort.aborted) return null;
      const reply = await OperatorHost.postWrite(`${path}/status`, JSON.stringify({ request_id: request.id, text: request.text, quotes: request.quotes }));
      const receipt = reply.status === 200 && !abort.aborted ? decodePmInputReceipt(JSON.parse(reply.body)) : null;
      return receipt?.request_id === request.id ? receipt : null;
    },
    decideApproval: (operationId,target)=>postDecodedWrite(`${path}/approval`,{...target},raw=>{
      const receipt=decodePmApprovalReceipt(raw);
      if(!receipt||!matchesPmApprovalTarget(receipt,target)||receipt.decision!==target.decision)throw new Error('pm_approval_unverified');
      return receipt;
    },operationId),
    requestId: () => OperatorHost.randomUuid(),
    send: (requestId, text, quotes) => postDecodedWrite(`${path}/messages`, { text, quotes }, decodePmChatAccepted, requestId),
    stop: (operationId, target) => postDecodedWrite(`${path}/abort`, { ...target }, raw => {
      const receipt = decodePmInputReceipt(raw);
      if (!receipt || !matchesPmStopTarget(receipt, target) || receipt.stop_requested_at === null) throw new Error('pm_stop_unverified');
      return receipt;
    }, operationId),
    changeGoal: (before, goal) => postDecodedWrite(whiteboardGoalPath(repositoryId), { before, goal }, decodeWhiteboardGoal),
  };
}

export interface GoalDraft {
  readonly from: string;
  readonly text: string;
}

export interface PmChat {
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
  /** The entries that the next message points at. */
  readonly quotes: Accessor<readonly string[]>;
  /** A local HTTP request or goal write is on its way, not a running PM attempt. */
  readonly busy: Accessor<boolean>;
  readonly failure: Accessor<OperatorWriteFailure | null>;
  /** The goal in work, with the text that it started from; null when nobody edits it. */
  readonly goalDraft: Accessor<GoalDraft | null>;
  /** The saved goal and the PM admission are separate facts. */
  readonly goalFollowUp: Accessor<boolean | null>;
  readonly setDraft: (text: string) => void;
  /** An empty message points at the last pressed box. A begun message collects every pressed box. */
  readonly quote: (id: string) => void;
  readonly unquote: (id: string) => void;
  readonly clearQuotes: () => void;
  readonly send: () => Promise<boolean>;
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
const drafts = new Map<string, { readonly draft: string; readonly quotes: readonly string[]; readonly goal: GoalDraft | null; readonly goalFollowUp: boolean | null; readonly pending: PendingAdmission | null }>();

const reportsOf = (view: PmThreadView) => view.entries.flatMap(({ receipt }) => {
  const result = receipt.settlement;
  if (result?.state === "completed") return [...(result.effects.kind === "resolved" ? result.effects.references : []), ...(result.distillation.kind === "verified" ? result.distillation.references : [])];
  if (result?.state === "unknown" && result.pending) return [...(result.pending.effects.kind === "resolved" ? result.pending.effects.references : []), ...result.pending.distillation_refs];
  return [];
});

export function createPmChat(key: string, ports: PmChatPorts, onBoardChanged: () => void): PmChat {
  const kept = drafts.get(key);
  const view = signal<PmThreadView | null>(null);
  const before = signal<number | null>(null);
  const pending = signal<PendingAdmission | null>(kept?.pending ?? null);
  const unread = signal(false);
  const approvals = signal<readonly PmApprovalReceipt[]>([]);
  const approvalsUnread = signal(true);
  const observedAt = signal<number | null>(null);
  let poll: PmDisplayPoll | null = null;
  let hasObservation = false;
  const pendingApproval=signal<Readonly<Record<string,{readonly target:PmApprovalTarget;readonly operationId:string}>>>({});
  const clearApproval=(relayId:string)=>{const next={...untracked(()=>pendingApproval())};delete next[relayId];pendingApproval.set(next);};
  const draft = signal(kept?.draft ?? "");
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

  const keep = () => { if (!ended) drafts.set(key, untracked(() => ({ draft: draft(), quotes: quotes(), goal: goalDraft(), goalFollowUp: goalFollowUp(), pending: pending() }))); };
  const acknowledge = () => {
    pending.set(null);
    draft.set("");
    quotes.set([]);
    failure.set(null);
  };

  const read = async () => {
    clearTimeout(timer);
    reading?.abort();
    const own = new AbortController();
    reading = own;
    const waiting = untracked(() => pending());
    const verification = waiting === null ? Promise.resolve(null) : ports.verifyPending(waiting, own.signal).catch(() => null);
    const joined = await ports.read(untracked(() => before()), own.signal).catch(() => null);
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
    const confirmed = await verification;
    if (own.signal.aborted || ended) return;
    // The status route verifies both UUID and canonical request digest. A Thread row (even the earliest) can be a collision.
    if (waiting !== null && confirmed?.request_id === waiting.id && untracked(() => pending()) === waiting) {
      batch(acknowledge);
      keep();
    }
    const active = next !== null && (next.first_unresolved?.state === "running" || next.first_unresolved?.state === "queued"
      || requests?.some(approval => approval.state === "pending" || approval.state === "deciding")
      || untracked(() => pending()) !== null);
    poll = nextPmDisplayPoll(poll, next === null ? "unavailable" : active ? "active" : "quiet", next !== null && changed);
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
    if (!ended) void read();
    return answer.state === "ok";
  };

  const set = (change: () => void) => {
    batch(change);
    keep();
  };

  return {
    view, approvals, approvalsUnread, observedAt, refresh: () => { poll = null; void read(); }, pendingApproval, before, pending, unread, draft, quotes, busy, failure, goalDraft, goalFollowUp,
    setDraft: (text) => { if (!untracked(() => pending() || busy())) set(() => draft.set(text)); },
    quote: (id) => set(() => {
      if (untracked(() => pending() || busy())) return;
      const [now, text] = untracked(() => [quotes(), draft()] as const);
      if (now.includes(id)) return;
      quotes.set(text.trim() === "" ? [id] : [...now, id].slice(-PM_CHAT_MAX_QUOTES));
    }),
    unquote: (id) => { if (!untracked(() => pending() || busy())) set(() => quotes.set(untracked(() => quotes()).filter((each) => each !== id))); },
    clearQuotes: () => { if (!untracked(() => pending() || busy())) set(() => quotes.set([])); },
    send: async () => {
      if (untracked(() => busy())) return false;
      let request = untracked(() => pending());
      if (request === null) {
        if (untracked(() => unread() || view() === null)) return false;
        const text = pmChatText(untracked(() => draft()));
        if (text === "" || pmChatTooLong(text)) return false;
        try { request = { id: ports.requestId(), text, quotes: [...untracked(() => quotes())] }; }
        catch { failure.set({ state: "unreachable" }); return false; }
        set(() => pending.set(request));
      }
      const own = request;
      return write(async () => {
        const answer = await ports.send(own.id, own.text, own.quotes);
        return answer.state === "ok" && answer.value.turn_id !== own.id ? { state: "unreadable" } as const : answer;
      }, () => {
        if (untracked(() => pending()?.id) === own.id) acknowledge();
        before.set(null);
      }, (why) => {
        // Only explicit pre-admission refusals permit a new identity. Keep the exact original input on uncertainty.
        if (untracked(() => pending()?.id) !== own.id) { failure.set(null); return; }
        if (!admissionUncertain(why)) pending.set(null);
      });
    },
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
      if (cursor !== null) { before.set(cursor); void read(); }
    },
    latest: () => { before.set(null); void read(); },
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
        goalFollowUp.set(value.pm_accepted);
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
