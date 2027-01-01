import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';
import { parseOperatorRequestId } from '../evidence/idempotency';
import { isPublicPmText } from '../security/public-board-text';

export type PmApprovalDecision = 'allow_once' | 'reject';
export type PmApprovalState = 'pending' | 'deciding' | 'answered' | 'unknown' | 'expired';
/** Internal immutable binding of the native held request; no raw native identifiers or tool input are persisted. */
export interface PmApprovalOffer {
  readonly harness: string;
  readonly model: string;
  readonly native_session_sha256: string;
  readonly native_request_sha256: string;
  readonly native_seq: number;
  readonly action_sha256: string;
  readonly title: string;
  readonly details: string;
  readonly decisions: readonly PmApprovalDecision[];
}
export interface PmApprovalReceipt {
  readonly relay_id: string;
  readonly repository_id: string;
  readonly pm_id: string;
  readonly input_request_id: string;
  readonly attempt_id: string;
  readonly config_revision: string;
  readonly harness: string;
  readonly model: string;
  readonly native_seq: number;
  readonly action_sha256: string;
  readonly title: string;
  readonly details: string;
  readonly decisions: readonly PmApprovalDecision[];
  readonly state: PmApprovalState;
  readonly created_at: string;
  readonly decision: PmApprovalDecision | null;
  readonly decided_at: string | null;
  readonly answer_seq: number | null;
}
export interface PmApprovalTarget {
  readonly relay_id: string;
  readonly attempt_id: string;
  readonly native_seq: number;
  readonly action_sha256: string;
  readonly decision: PmApprovalDecision;
}
const digest = (v: unknown): v is string => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/u.test(v);
const seq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const time = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const choice = (v: unknown): v is PmApprovalDecision => v === 'allow_once' || v === 'reject';
const choices = (v: unknown): v is readonly PmApprovalDecision[] => Array.isArray(v) && v.length > 0 && v.length <= 2 && v.every(choice) && new Set(v).size === v.length;
const title = (v: unknown): v is string => isPublicPmText(v) && v.length > 0 && v.length <= 300;
const details = (v: unknown): v is string => isPublicPmText(v) && v.length > 0 && v.length <= 6000;
const harness = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9._-]{0,63}$/u.test(v) && isPublicPmText(v);
const model = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/u.test(v) && isPublicPmText(v);
const shape = (v: unknown, keys: string): v is Record<string, unknown> => isRecord(v) && Object.keys(v).sort().join(',') === keys;
export function decodePmApprovalOffer(v: unknown): PmApprovalOffer | null {
  if (!shape(v, 'action_sha256,decisions,details,harness,model,native_request_sha256,native_seq,native_session_sha256,title')
    || !digest(v.action_sha256) || !digest(v.native_session_sha256) || !digest(v.native_request_sha256) || !seq(v.native_seq)
    || !harness(v.harness) || !model(v.model) || !title(v.title) || !details(v.details) || !choices(v.decisions)
    || (v.decisions.includes('allow_once') && sha256Prefixed(v.details) !== v.action_sha256)) return null;
  return v as unknown as PmApprovalOffer;
}
export function decodePmApprovalTarget(v: unknown): PmApprovalTarget | null {
  if (!shape(v, 'action_sha256,attempt_id,decision,native_seq,relay_id') || !parseOperatorRequestId(v.relay_id) || !parseOperatorRequestId(v.attempt_id)
    || !seq(v.native_seq) || !digest(v.action_sha256) || !choice(v.decision)) return null;
  return v as unknown as PmApprovalTarget;
}
export function matchesPmApprovalTarget(receipt: PmApprovalReceipt, target: PmApprovalTarget): boolean {
  return receipt.relay_id === target.relay_id && receipt.attempt_id === target.attempt_id && receipt.native_seq === target.native_seq
    && receipt.action_sha256 === target.action_sha256 && receipt.decisions.includes(target.decision);
}
export function decodePmApprovalReceipt(v: unknown): PmApprovalReceipt | null {
  if (!shape(v, 'action_sha256,answer_seq,attempt_id,config_revision,created_at,decided_at,decision,decisions,details,harness,input_request_id,model,native_seq,pm_id,relay_id,repository_id,state,title')
    || !parseOperatorRequestId(v.relay_id) || !parseOperatorRequestId(v.input_request_id) || !parseOperatorRequestId(v.attempt_id)
    || typeof v.repository_id !== 'string' || !/^[1-9][0-9]*$/u.test(v.repository_id) || !Number.isSafeInteger(Number(v.repository_id))
    || typeof v.pm_id !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/u.test(v.pm_id) || !isPublicPmText(v.pm_id)
    || !digest(v.config_revision) || !harness(v.harness) || !model(v.model) || !seq(v.native_seq) || !digest(v.action_sha256)
    || !title(v.title) || !details(v.details) || !choices(v.decisions) || (v.decisions.includes('allow_once') && sha256Prefixed(v.details) !== v.action_sha256) || !time(v.created_at)
    || !['pending','deciding','answered','unknown','expired'].includes(String(v.state))) return null;
  const acted = v.state === 'deciding' || v.state === 'answered' || v.state === 'unknown';
  if (acted ? !choice(v.decision) || !v.decisions.includes(v.decision) || !time(v.decided_at) : v.decision !== null || v.decided_at !== null) return null;
  if (v.state === 'answered' ? !seq(v.answer_seq) || v.answer_seq <= v.native_seq : v.answer_seq !== null) return null;
  return v as unknown as PmApprovalReceipt;
}
export function decodePmApprovalList(value: unknown): readonly PmApprovalReceipt[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const receipts = value.map(decodePmApprovalReceipt);
  if (receipts.some(item => item === null) || new Set(receipts.map(item => item?.relay_id)).size !== receipts.length) return null;
  return receipts as PmApprovalReceipt[];
}
