import { randomUUID } from 'node:crypto';
import { matchesPmApprovalTarget, type PmApprovalDecision, type PmApprovalOffer, type PmApprovalReceipt, type PmApprovalTarget } from '../../core/board/pm-native-approval';
import type { MailboxStore, PmInputRow, PmInputScope } from './mailbox-store';

/** The actual owning adapter supplies these closures; no model/socket caller can register one. */
export interface PmApprovalLive {
  /** Must prove the original live root native session/request/seq/action remains pending. */
  readonly pending: () => boolean;
  /** Returns the verified native response sequence, never a guessed success. */
  readonly answer: (decision: PmApprovalDecision) => Promise<number | null>;
}
interface Held {
  readonly live: PmApprovalLive;
  readonly signal: AbortSignal;
  readonly finish: (value: PmApprovalReceipt | null) => void;
}

/** Volatile callbacks only. The same SQLite store is the receipt/decision authority; restart never reconstructs callbacks. */
export function createPmApprovalRelay(store: MailboxStore, options: { readonly answerMs?: number } = {}) {
  const held = new Map<string,Held>();
  let closed = false;
  function isPending(live: PmApprovalLive): boolean { try { return live.pending(); } catch { return false; } }
  function expire(id: string) {
    const item = held.get(id);
    if (!item) return;
    held.delete(id);
    let receipt: PmApprovalReceipt | null = null;
    try { receipt=store.expirePmApproval(id); } catch { /* Restart expires any surviving durable intent; never answer. */ }
    item.finish(receipt);
  }
  async function hold(claim: PmInputRow, offer: PmApprovalOffer, live: PmApprovalLive, signal: AbortSignal): Promise<PmApprovalReceipt | null> {
    if (closed || signal.aborted || !isPending(live)) return null;
    const id=randomUUID();
    const receipt=store.openPmApproval(claim,id,offer);
    if (!receipt) return null;
    return new Promise(resolve=>{
      const abort=()=>expire(id);
      held.set(id,{live,signal,finish(value){signal.removeEventListener('abort',abort);resolve(value);}});
      signal.addEventListener('abort',abort,{once:true});
      if (signal.aborted || !isPending(live)) expire(id);
    });
  }
  async function decide(scope: PmInputScope,target: PmApprovalTarget): Promise<PmApprovalReceipt | null> {
    if (closed) return null;
    const current=store.readPmApproval(scope,target.relay_id);
    if (!current || !matchesPmApprovalTarget(current,target)) return null;
    if (current.state!=='pending') return current.decision===target.decision ? current : null;
    const item=held.get(target.relay_id);
    if (!item || item.signal.aborted || !isPending(item.live)) { if (item) expire(target.relay_id); return null; }
    // The caller already revalidated the exact registered project. All DB/CAS and callback admission here are synchronous before await.
    const intent=store.decidePmApproval(scope,target);
    if (!intent) return null;
    if (item.signal.aborted || !isPending(item.live)) { expire(target.relay_id); return store.readPmApproval(scope,target.relay_id); }
    let answerSeq: number|null=null;
    let timer: ReturnType<typeof setTimeout>|undefined;
    let abort: (()=>void)|undefined;
    try {
      answerSeq=await Promise.race([
        item.live.answer(target.decision).catch(()=>null),
        new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),options.answerMs??10_000);abort=()=>resolve(null);item.signal.addEventListener('abort',abort,{once:true});if(item.signal.aborted)resolve(null);}),
      ]);
    } catch { /* A native throw after intent is an unknown answer, never re-issue. */ }
    finally {clearTimeout(timer);if(abort)item.signal.removeEventListener('abort',abort);}
    if (held.get(target.relay_id)!==item) return store.readPmApproval(scope,target.relay_id);
    held.delete(target.relay_id);
    let receipt: PmApprovalReceipt|null=null;
    try {receipt=store.finishPmApproval(target.relay_id,answerSeq)??store.readPmApproval(scope,target.relay_id);}
    finally {item.finish(receipt);}
    return receipt;
  }
  return { hold,decide,close(){closed=true;for(const id of [...held.keys()])expire(id);} };
}
