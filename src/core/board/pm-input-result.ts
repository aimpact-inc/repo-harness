import { isRecord } from '../evidence/is-record';
import { parseOperatorRequestId } from '../evidence/idempotency';
import { MAILBOX_THREAD_REF_PATTERN, PM_CHAT_MAX_QUOTES, PM_CHAT_QUOTE_ID } from './mailbox';
import { decodePmBrainIdentity,type PmConfiguredBrain } from './pm-configuration';
import { isPrivateBoardText, isPublicPmText, publicPmText } from '../security/public-board-text';

/** The executor asserts readback, not the shape decoder. No new source of project truth. */
export type PmInputDistillation =
  | { readonly kind: 'no_change' }
  | { readonly kind: 'verified'; readonly references: readonly string[] }
  | { readonly kind: 'pending'; readonly reason: 'record_missing_or_mismatch'; readonly references: readonly string[] };

export type PmInputEffects =
  | { readonly kind: 'none' }
  | { readonly kind: 'resolved'; readonly references: readonly string[] };

/** Actual completed fallback identity, not a native SessionRef or permission grant. */
export interface PmBrainFallback {
  readonly from:Pick<PmConfiguredBrain,'harness'|'model'>;
  readonly to:Pick<PmConfiguredBrain,'harness'|'model'>;
  readonly reason:string;
}

export interface PmPendingEvidence {
  readonly reply: string;
  readonly effects: PmInputEffects;
  /** Confirmed canonical source references available so far; may be empty if extraction failed before a write. */
  readonly distillation_refs: readonly string[];
}

/** One exact turn attempt's outcome; cleanup and evidence must not be inferred from a reply. */
export type PmInputSettlement =
  | { readonly state: 'cancelled'; readonly reason: 'owner_cancelled_before_submission'; readonly cleanup: 'confirmed' }
  | {
    readonly state: 'completed';
    readonly reply: string;
    readonly cleanup: 'confirmed';
    readonly effects: PmInputEffects;
    readonly distillation: PmInputDistillation;
    readonly brain_fallback?:PmBrainFallback;
  }
  | {
    /** All attempted candidates were proved not submitted and resources already reclaimed. */
    readonly state: 'deferred';
    readonly reason: string;
    readonly cleanup: 'confirmed';
    readonly retry_at: string;
  }
  | {
    readonly state: 'unknown';
    readonly reason: string;
    readonly cleanup: 'confirmed' | 'unknown';
    readonly pending?: PmPendingEvidence;
    readonly brain_fallback?:PmBrainFallback;
  };

const keys = (record: Record<string, unknown>, expected: string) => Object.keys(record).sort().join(',') === expected;
const code = /^[a-z][a-z0-9_]{0,95}$/u;
function decodeBrainFallback(value:unknown):PmBrainFallback|null {
  if(!isRecord(value)||!keys(value,'from,reason,to')||typeof value.reason!=='string'||!code.test(value.reason)||!isPublicPmText(value.reason))return null;
  const from=decodePmBrainIdentity(value.from),to=decodePmBrainIdentity(value.to);
  return from&&to&&(from.harness!==to.harness||from.model!==to.model)?{from,to,reason:value.reason}:null;
}
function readReferences(value: unknown, allowEmpty = false): readonly string[] | null {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 32
    || !value.every(ref => typeof ref === 'string' && ref.trim() === ref && ref.length > 0 && ref.length <= 512
      && !/[\r\n]/u.test(ref) && isPublicPmText(ref) && !isPrivateBoardText(ref))
    || new Set(value).size !== value.length) return null;
  return [...value];
}
function references(item: Record<string, unknown>): readonly string[] | null {
  return keys(item, 'kind,references') ? readReferences(item.references) : null;
}
function decodeEffects(effect: unknown): PmInputEffects | null {
  if (!isRecord(effect)) return null;
  if (effect.kind === 'none' && keys(effect, 'kind')) return { kind: 'none' };
  if (effect.kind === 'resolved') {
    const refs = references(effect);
    if (refs !== null) return { kind: 'resolved', references: refs };
  }
  return null;
}

/** Validate and sanitize before any durable write, including untrusted native replies. */
export function decodePmInputSettlement(value: unknown): PmInputSettlement | null {
  if (!isRecord(value)) return null;
  if (value.state === 'cancelled') return keys(value, 'cleanup,reason,state') && value.reason === 'owner_cancelled_before_submission'
    && value.cleanup === 'confirmed' ? cancelledPmInput() : null;
  if (value.state === 'deferred') {
    if (!keys(value, 'cleanup,reason,retry_at,state') || value.cleanup !== 'confirmed' || typeof value.reason !== 'string'
      || !code.test(value.reason) || !isPublicPmText(value.reason) || typeof value.retry_at !== 'string'
      || !Number.isFinite(Date.parse(value.retry_at))) return null;
    return { state: 'deferred', reason: value.reason, cleanup: 'confirmed', retry_at: new Date(value.retry_at).toISOString() };
  }
  if (value.state === 'unknown') {
    const hasPending = 'pending' in value, hasFallback = 'brain_fallback' in value;
    const expected = (hasFallback ? 'brain_fallback,' : '') + (hasPending ? 'cleanup,pending,reason,state' : 'cleanup,reason,state');
    if (!keys(value, expected) || typeof value.reason !== 'string' || !code.test(value.reason)
      || !isPublicPmText(value.reason) || (value.cleanup !== 'unknown' && value.cleanup !== 'confirmed')) return null;
    const fallback = hasFallback ? decodeBrainFallback(value.brain_fallback) : undefined;
    if (fallback === null || (hasFallback && value.cleanup !== 'confirmed')) return null;
    const base: Extract<PmInputSettlement, {state:'unknown'}> = { state: 'unknown', reason: value.reason, cleanup: value.cleanup, ...(fallback ? {brain_fallback:fallback} : {}) };
    if (!hasPending) return base;
    if (value.cleanup !== 'confirmed' || !isRecord(value.pending) || !keys(value.pending, 'distillation_refs,effects,reply')
      || typeof value.pending.reply !== 'string') return null;
    const effects = decodeEffects(value.pending.effects);
    const refs = readReferences(value.pending.distillation_refs, true);
    if (effects === null || refs === null) return null;
    return { ...base, pending: { reply: publicPmText(value.pending.reply), effects, distillation_refs: refs } };
  }
  if (value.state !== 'completed' || !keys(value, 'brain_fallback' in value ? 'brain_fallback,cleanup,distillation,effects,reply,state' : 'cleanup,distillation,effects,reply,state')
    || typeof value.reply !== 'string' || value.cleanup !== 'confirmed'
    || !isRecord(value.distillation) || !isRecord(value.effects)) return null;
  const effects = decodeEffects(value.effects);
  const fallback='brain_fallback' in value?decodeBrainFallback(value.brain_fallback):undefined;
  if (effects === null||fallback===null) return null;
  const item = value.distillation;
  let distillation: PmInputDistillation;
  if (item.kind === 'no_change' && keys(item, 'kind')) distillation = { kind: 'no_change' };
  else if (item.kind === 'verified') {
    const refs = references(item);
    if (refs === null) return null;
    distillation = { kind: 'verified', references: refs };
  } else if (item.kind === 'pending' && keys(item, 'kind,reason,references') && item.reason === 'record_missing_or_mismatch') {
    const refs = readReferences(item.references, true);
    if (refs === null) return null;
    distillation = { kind: 'pending', reason: item.reason, references: refs };
  } else return null;
  return { state: 'completed', reply: publicPmText(value.reply), cleanup: 'confirmed', effects, distillation,...(fallback?{brain_fallback:fallback}:{}) };
}

/** A completed receipt with only the original evidence retained, never accepted as an executor settlement. */
export type PmRetiredSettlement = Omit<Extract<PmInputSettlement, { state: 'completed' }>, 'reply' | 'brain_fallback'> & {
  readonly reply: null;
  readonly retired_at: string;
};
export function decodePmReceiptSettlement(value: unknown): PmInputSettlement | PmRetiredSettlement | null {
  if (!isRecord(value) || !('retired_at' in value)) return decodePmInputSettlement(value);
  if (!keys(value, 'cleanup,distillation,effects,reply,retired_at,state') || value.reply !== null
    || typeof value.retired_at !== 'string' || !Number.isFinite(Date.parse(value.retired_at))) return null;
  const { retired_at, ...rest } = value;
  const projected = decodePmInputSettlement({ ...rest, reply: '' });
  return projected?.state === 'completed' && projected.distillation.kind !== 'pending' ? { ...projected, reply: null, retired_at } : null;
}

export const cancelledPmInput = (): PmInputSettlement => ({ state: 'cancelled', reason: 'owner_cancelled_before_submission', cleanup: 'confirmed' });

export const unknownPmInput = (reason: string): PmInputSettlement =>
  ({ state: 'unknown', reason, cleanup: 'unknown' });


/** Owner attestation, not a successful effect/turn or evidence of non-submission. */
export const PM_UNKNOWN_DISPOSITION = 'abandoned_after_verified_cleanup_and_reconciled_effects' as const;
export interface PmUnknownDispositionDecision {
  readonly kind: typeof PM_UNKNOWN_DISPOSITION;
  readonly effects_reconciled: true;
  readonly evidence: readonly string[];
  readonly recommendation: string;
}
export interface PmUnknownDispositionTarget extends PmUnknownDispositionDecision {
  readonly target_request_id: string;
  readonly expected_seq: number;
  readonly expected_config_revision: string;
  readonly expected_attempt_id: string;
  readonly expected_sha256: string;
}
export interface PmUnknownDispositionReceipt extends PmUnknownDispositionDecision {
  readonly operation_id: string;
  readonly recorded_at: string;
  readonly cleanup_source: 'native_completion' | 'settlement_confirmed';
}
export type PmUnknownDispositionPreview =
  | { readonly state: 'ready'; readonly expected_sha256: string; readonly cleanup_source: PmUnknownDispositionReceipt['cleanup_source'] }
  | { readonly state: 'unavailable'; readonly reason: 'not_exact_head' | 'source_unverified' | 'cleanup_unverified' | 'approval_unresolved' };

export function decodePmUnknownDispositionPreview(value:unknown):PmUnknownDispositionPreview|null {
  if(!isRecord(value))return null;
  if(value.state==='ready'&&keys(value,'cleanup_source,expected_sha256,state')&&revision(value.expected_sha256)
    &&(value.cleanup_source==='native_completion'||value.cleanup_source==='settlement_confirmed'))return {state:'ready',expected_sha256:value.expected_sha256,cleanup_source:value.cleanup_source};
  if(value.state==='unavailable'&&keys(value,'reason,state')&&['not_exact_head','source_unverified','cleanup_unverified','approval_unresolved'].includes(value.reason as string))
    return {state:'unavailable',reason:value.reason as Extract<PmUnknownDispositionPreview,{state:'unavailable'}>['reason']};
  return null;
}

function dispositionDecision(value:Record<string,unknown>):PmUnknownDispositionDecision|null {
  const evidence=readReferences(value.evidence);
  if(value.kind!==PM_UNKNOWN_DISPOSITION||value.effects_reconciled!==true||!evidence||evidence.length>8
    ||typeof value.recommendation!=='string'||value.recommendation.trim()!==value.recommendation||value.recommendation.length===0
    ||value.recommendation.length>500||/[\r\n]/u.test(value.recommendation)||!isPublicPmText(value.recommendation)||isPrivateBoardText(value.recommendation))return null;
  return {kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence,recommendation:value.recommendation};
}
export function decodePmUnknownDispositionTarget(value:unknown):PmUnknownDispositionTarget|null {
  if(!isRecord(value)||!keys(value,'effects_reconciled,evidence,expected_attempt_id,expected_config_revision,expected_seq,expected_sha256,kind,recommendation,target_request_id')
    ||!parseOperatorRequestId(value.target_request_id)||!parseOperatorRequestId(value.expected_attempt_id)||!positive(value.expected_seq)
    ||!revision(value.expected_config_revision)||!revision(value.expected_sha256))return null;
  const decision=dispositionDecision(value);
  return decision?{...decision,target_request_id:value.target_request_id as string,expected_seq:value.expected_seq,
    expected_config_revision:value.expected_config_revision,expected_attempt_id:value.expected_attempt_id as string,expected_sha256:value.expected_sha256}:null;
}
export function decodePmUnknownDispositionReceipt(value:unknown):PmUnknownDispositionReceipt|null {
  if(!isRecord(value)||!keys(value,'cleanup_source,effects_reconciled,evidence,kind,operation_id,recommendation,recorded_at')
    ||!parseOperatorRequestId(value.operation_id)||!time(value.recorded_at)||(value.cleanup_source!=='native_completion'&&value.cleanup_source!=='settlement_confirmed'))return null;
  const decision=dispositionDecision(value);
  return decision?{...decision,operation_id:value.operation_id as string,recorded_at:value.recorded_at,cleanup_source:value.cleanup_source}:null;
}

/** Project-scoped durable admission projection; no internal payload digest or raw native transcript. */
export type PmInputState = 'queued' | 'running' | 'completed' | 'unknown' | 'deferred' | 'cancelled';
export type PmInputBlockedReason = 'configuration_changed' | 'earlier_configuration_changed' | 'outcome_unknown'
  | 'earlier_outcome_unknown' | 'earlier_identity_changed' | 'retry_scheduled' | 'earlier_deferred' | null;
export interface PmInputReceipt {
  readonly seq: number;
  readonly repository_id: string;
  readonly pm_id: string;
  readonly request_id: string;
  readonly state: PmInputState;
  readonly attempt_id: string | null;
  readonly config_revision: string;
  readonly blocked_reason: PmInputBlockedReason;
  readonly settlement: PmInputSettlement | PmRetiredSettlement | null;
  readonly settled_at: string | null;
  /** Separate Owner disposition; original unknown state and effects remain unknown. */
  readonly disposition?: PmUnknownDispositionReceipt;
  /** Owner requested this exact input/attempt stop; process/effects need separate settlement. */
  readonly stop_requested_at: string | null;
}
export interface PmThreadEntry {
  readonly receipt: PmInputReceipt;
  readonly created_at: string;
  readonly source: 'typed' | 'note' | 'work' | 'mail' | 'goal' | null;
  /** Exact historical worker report sender, not a session or worker outcome. */
  readonly worker_thread_id: string | null;
  readonly prompt: string | null;
  readonly quotes: readonly string[];
}
/** Observed mailbox route, not a native-process or cleanup receipt. */
export interface PmMailboxRouteStatus {
  readonly state: 'logical_active' | 'logical_not_activated' | 'legacy_reconciliation_pending' | 'identity_mismatch';
  readonly legacy_active: number;
  readonly legacy_queued: number;
  readonly legacy_acknowledged: number;
  readonly legacy_slots: number;
  readonly legacy_wakes: number;
  readonly legacy_relaunches: number;
  readonly legacy_recovery_pending?:true;
}
export function legacyPmPending(counts: Omit<PmMailboxRouteStatus,'state'>): boolean {
  return counts.legacy_active > 0 || counts.legacy_queued > 0 || counts.legacy_acknowledged > 0
    || counts.legacy_slots > 0 || counts.legacy_wakes > 0 || counts.legacy_relaunches > 0;
}
export function decodePmMailboxRouteStatus(value: unknown): PmMailboxRouteStatus | null {
  if (!isRecord(value) || !keys(value, 'legacy_recovery_pending' in value ? 'legacy_acknowledged,legacy_active,legacy_queued,legacy_recovery_pending,legacy_relaunches,legacy_slots,legacy_wakes,state':'legacy_acknowledged,legacy_active,legacy_queued,legacy_relaunches,legacy_slots,legacy_wakes,state')
    || ('legacy_recovery_pending' in value&&(value.legacy_recovery_pending!==true||value.state!=='logical_active'))
    || !['logical_active','logical_not_activated','legacy_reconciliation_pending','identity_mismatch'].includes(value.state as string)) return null;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!count(value.legacy_active) || !count(value.legacy_queued) || !count(value.legacy_acknowledged)
    || !count(value.legacy_slots) || !count(value.legacy_wakes) || !count(value.legacy_relaunches)) return null;
  const counts = { legacy_active:value.legacy_active, legacy_queued:value.legacy_queued, legacy_acknowledged:value.legacy_acknowledged,
    legacy_slots:value.legacy_slots,legacy_wakes:value.legacy_wakes,legacy_relaunches:value.legacy_relaunches };
  const legacy = legacyPmPending(counts);
  if (value.state !== 'identity_mismatch' && (value.state === 'legacy_reconciliation_pending') !== legacy) return null;
  return { state:value.state as PmMailboxRouteStatus['state'], ...counts,...(value.legacy_recovery_pending===true?{legacy_recovery_pending:true as const}:{}) };
}
export interface PmCutoverPreview {
  readonly route: PmMailboxRouteStatus;
  readonly preview_sha256: string | null;
  readonly reason: 'ready' | 'legacy_route_not_exact' | 'legacy_records_pending' | 'restart_in_flight' | 'legacy_input_pending_or_unknown';
}
export interface PmCutoverReceipt {
  readonly state: 'owner_attested';
  readonly repository_id: string;
  readonly request_id: string;
  readonly preview_sha256: string;
  readonly attested_at: string;
}
export function decodePmCutoverPreview(value:unknown):PmCutoverPreview|null {
  if(!isRecord(value)||!keys(value,'preview_sha256,reason,route'))return null;
  const route=decodePmMailboxRouteStatus(value.route);
  if(!route||!['ready','legacy_route_not_exact','legacy_records_pending','restart_in_flight','legacy_input_pending_or_unknown'].includes(value.reason as string)
    ||(value.reason==='ready'?!revision(value.preview_sha256)||route.state!=='legacy_reconciliation_pending'||route.legacy_active!==1||legacyPmPending({...route,legacy_active:0}):value.preview_sha256!==null))return null;
  return {route,preview_sha256:value.preview_sha256 as string|null,reason:value.reason as PmCutoverPreview['reason']};
}
export function decodePmCutoverReceipt(value:unknown):PmCutoverReceipt|null {
  if(!isRecord(value)||!keys(value,'attested_at,preview_sha256,repository_id,request_id,state')||value.state!=='owner_attested'
    ||!repositoryId(value.repository_id)||!parseOperatorRequestId(value.request_id)||!revision(value.preview_sha256)
    ||typeof value.attested_at!=='string'||!Number.isFinite(Date.parse(value.attested_at)))return null;
  return value as unknown as PmCutoverReceipt;
}
/** Only existing mailbox registrations, not native execution or archived history. */
export interface PmRegisteredWorkerDirectory {
  readonly threads: readonly { readonly thread_id:string; readonly issue:number|null }[];
  readonly truncated: boolean;
}
export interface PmThreadView {
  readonly repository_id: string;
  readonly pm_id: string;
  readonly thread_id: 'main';
  readonly mailbox_route: PmMailboxRouteStatus;
  readonly registered_workers: PmRegisteredWorkerDirectory | null;
  readonly entries: readonly PmThreadEntry[];
  readonly first_unresolved: PmInputReceipt | null;
  readonly blocked_by_other_identity: boolean;
  readonly next_before_seq: number | null;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const repositoryId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
const pmId = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,62}$/u.test(value) && isPublicPmText(value);
const time = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const revision = (value: unknown): value is string => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
const states: readonly unknown[] = ['queued','running','completed','unknown','deferred','cancelled'];
const reasons: readonly unknown[] = [null,'configuration_changed','earlier_configuration_changed','outcome_unknown','earlier_outcome_unknown','earlier_identity_changed','retry_scheduled','earlier_deferred'];

export function decodePmInputReceipt(value: unknown): PmInputReceipt | null {
  if (!isRecord(value) || !keys(value, 'disposition' in value ? 'attempt_id,blocked_reason,config_revision,disposition,pm_id,repository_id,request_id,seq,settled_at,settlement,state,stop_requested_at' : 'attempt_id,blocked_reason,config_revision,pm_id,repository_id,request_id,seq,settled_at,settlement,state,stop_requested_at')
    || !positive(value.seq) || !repositoryId(value.repository_id) || !pmId(value.pm_id) || !parseOperatorRequestId(value.request_id)
    || !states.includes(value.state) || !revision(value.config_revision) || !reasons.includes(value.blocked_reason)) return null;
  const attempted = value.state === 'running' || value.state === 'completed' || value.state === 'unknown' || value.state === 'deferred';
  if (value.state === 'cancelled' ? value.attempt_id !== null && !parseOperatorRequestId(value.attempt_id)
    : attempted ? !parseOperatorRequestId(value.attempt_id) : value.attempt_id !== null) return null;
  if (value.stop_requested_at !== null && !time(value.stop_requested_at)) return null;
  if (value.state === 'cancelled' && value.stop_requested_at === null || value.state === 'queued' && value.stop_requested_at !== null
    || value.state === 'deferred' && value.stop_requested_at !== null) return null;
  const settled = value.state === 'completed' || value.state === 'unknown' || value.state === 'deferred' || value.state === 'cancelled';
  const result = decodePmReceiptSettlement(value.settlement);
  if (settled ? result?.state !== value.state || !time(value.settled_at) : value.settlement !== null || value.settled_at !== null) return null;
  if (result?.state === 'completed' && result.reply === null
    && Date.parse(result.retired_at) < Date.parse(value.settled_at as string)) return null;
  const disposition='disposition' in value?decodePmUnknownDispositionReceipt(value.disposition):null;
  if ('disposition' in value && (!disposition||value.state!=='unknown'||value.blocked_reason!==null
    ||!time(value.settled_at)||Date.parse(disposition.recorded_at)<Date.parse(value.settled_at)
    ||(disposition.cleanup_source==='settlement_confirmed'&&(result?.state!=='unknown'||result.cleanup!=='confirmed'))))return null;
  if (value.state === 'unknown' && value.blocked_reason !== (disposition?null:'outcome_unknown')) return null;
  if (value.state === 'deferred' && value.blocked_reason !== 'retry_scheduled' && value.blocked_reason !== 'configuration_changed') return null;
  return {
    seq: value.seq, repository_id: value.repository_id, pm_id: value.pm_id, request_id: value.request_id as string,
    state: value.state as PmInputState, attempt_id: value.attempt_id as string | null, config_revision: value.config_revision,
    blocked_reason: value.blocked_reason as PmInputBlockedReason, settlement: result, settled_at: value.settled_at as string | null, ...(disposition?{disposition}:{}), stop_requested_at: value.stop_requested_at as string | null,
  };
}

/** Strict bounded transport projection for native-only readers, not another history store. */
export function decodePmThreadView(value: unknown): PmThreadView | null {
  if (!isRecord(value) || !keys(value, 'blocked_by_other_identity,entries,first_unresolved,mailbox_route,next_before_seq,pm_id,registered_workers,repository_id,thread_id')
    || !repositoryId(value.repository_id) || !pmId(value.pm_id) || value.thread_id !== 'main'
    || typeof value.blocked_by_other_identity !== 'boolean' || (value.next_before_seq !== null && !positive(value.next_before_seq))
    || !Array.isArray(value.entries) || value.entries.length > 100) return null;
  const mailbox_route = decodePmMailboxRouteStatus(value.mailbox_route);
  if (mailbox_route === null) return null;
  let registered_workers: PmRegisteredWorkerDirectory|null = null;
  if (value.registered_workers !== null) {
    const directory=value.registered_workers;
    if(mailbox_route.state!=='logical_active'||!isRecord(directory)||!keys(directory,'threads,truncated')
      ||typeof directory.truncated!=='boolean'||!Array.isArray(directory.threads)||directory.threads.length>100
      ||(directory.truncated&&directory.threads.length!==100))return null;
    const threads: {thread_id:string;issue:number|null}[]=[];
    for(const worker of directory.threads){
      if(!isRecord(worker)||!keys(worker,'issue,thread_id')||typeof worker.thread_id!=='string'||!MAILBOX_THREAD_REF_PATTERN.test(worker.thread_id)
        ||(worker.issue!==null&&!positive(worker.issue))||threads.some(row=>row.thread_id===worker.thread_id))return null;
      threads.push({thread_id:worker.thread_id,issue:worker.issue});
    }
    registered_workers={threads,truncated:directory.truncated};
  }
  const same = (receipt: PmInputReceipt) => receipt.repository_id === value.repository_id && receipt.pm_id === value.pm_id;
  const entries: PmThreadEntry[] = [];
  let prior = 0;
  for (const row of value.entries) {
    if (!isRecord(row) || !keys(row, 'created_at,prompt,quotes,receipt,source,worker_thread_id') || !time(row.created_at)
      || ![null, 'typed', 'note', 'work', 'mail', 'goal'].includes(row.source as string | null)
      || (row.worker_thread_id!==null&&(registered_workers===null||row.source!=='mail'||row.prompt===null
        ||typeof row.worker_thread_id!=='string'||!MAILBOX_THREAD_REF_PATTERN.test(row.worker_thread_id)))
      || (row.prompt !== null && !isPublicPmText(row.prompt)) || !Array.isArray(row.quotes)
      || row.quotes.length > PM_CHAT_MAX_QUOTES || new Set(row.quotes).size !== row.quotes.length
      || !row.quotes.every(quote => typeof quote === 'string' && PM_CHAT_QUOTE_ID.test(quote))) return null;
    const receipt = decodePmInputReceipt(row.receipt);
    if (!receipt || !same(receipt) || receipt.seq <= prior) return null;
    if (receipt.settlement?.state === 'completed' && receipt.settlement.reply === null && row.source === 'typed' && row.prompt !== null) return null;
    prior = receipt.seq;
    entries.push({ receipt, created_at: row.created_at, source: row.source as 'typed' | 'note' | 'work' | 'mail' | 'goal' | null, prompt: row.prompt as string | null, worker_thread_id:row.worker_thread_id as string|null, quotes: row.quotes as string[] });
  }
  const first = decodePmInputReceipt(value.first_unresolved);
  if (value.first_unresolved !== null && (!first || !same(first) || first.state === 'completed' || first.state === 'cancelled' || first.disposition!==undefined)) return null;
  if (value.blocked_by_other_identity && first !== null) return null;
  if (value.next_before_seq !== null && value.next_before_seq !== entries[0]?.receipt.seq) return null;
  return { repository_id: value.repository_id, pm_id: value.pm_id, thread_id: 'main', mailbox_route, registered_workers, entries,
    first_unresolved: first, blocked_by_other_identity: value.blocked_by_other_identity, next_before_seq: value.next_before_seq as number | null };
}

/** The exact currently displayed input/attempt, not an operation UUID or a terminal address. */
export interface PmStopTarget {
  readonly target_request_id: string;
  readonly expected_seq: number;
  readonly expected_config_revision: string;
  readonly expected_attempt_id: string | null;
}
export function decodePmStopTarget(value: unknown): PmStopTarget | null {
  if (!isRecord(value) || !keys(value, 'expected_attempt_id,expected_config_revision,expected_seq,target_request_id')
    || !parseOperatorRequestId(value.target_request_id) || !positive(value.expected_seq) || !revision(value.expected_config_revision)
    || (value.expected_attempt_id !== null && !parseOperatorRequestId(value.expected_attempt_id))) return null;
  return { target_request_id: value.target_request_id as string, expected_seq: value.expected_seq,
    expected_config_revision: value.expected_config_revision, expected_attempt_id: value.expected_attempt_id as string | null };
}
export function matchesPmStopTarget(receipt: PmInputReceipt, target: PmStopTarget): boolean {
  return receipt.request_id === target.target_request_id && receipt.seq === target.expected_seq
    && receipt.config_revision === target.expected_config_revision && receipt.attempt_id === target.expected_attempt_id;
}
