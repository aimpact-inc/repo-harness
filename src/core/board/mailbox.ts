import { decodeReaders } from '../evidence/decode-readers';
import { isRecord } from '../evidence/is-record';
import { canonicalize } from '../evidence/canonical-json';
import { sha256Hex } from '../evidence/sha256';

export type MailboxSeatRole = 'worker' | 'orchestrator' | 'gatekeeper';

export const ROLES: readonly MailboxSeatRole[] = ['worker', 'orchestrator', 'gatekeeper'];

/** The only mailbox thread id of the orchestrator role. */
export const ORCHESTRATOR_THREAD_ID = 'orchestrator';

/** Opaque stable display identity for a logical mailbox Thread, independent of assignments or native executions. */
export interface MailboxThreadRef {
  readonly thread_id: string;
  readonly issue: number | null;
}
export const MAILBOX_THREAD_REF_PATTERN = /^thread_[0-9a-f]{32}$/u;
export function mailboxThreadId(repositoryRegistrationId:string, rawThreadId:string):string {
  return `thread_${sha256Hex(JSON.stringify(['thread',repositoryRegistrationId,rawThreadId])).slice(0,32)}`;
}
export function mailboxThreadRef(repositoryRegistrationId:string, rawThreadId:string):MailboxThreadRef {
  const issue= /^issue:([1-9]\d*)(?::|$)/u.exec(rawThreadId);
  const number=issue?Number(issue[1]):null;
  return {thread_id:mailboxThreadId(repositoryRegistrationId,rawThreadId),issue:number!==null&&Number.isSafeInteger(number)?number:null};
}


/**
 * The sender id and sender session of a Supervisor notice. Assignment ids are random UUIDs, so no seat has this id
 * and a notice never reads as mail from a seat or from the owner.
 */
export const MAILBOX_SUPERVISOR_SENDER = 'supervisor';
export const MAILBOX_FEEDBACK_SENDER = 'desktop-feedback';
export const MAILBOX_FEEDBACK_MAX_BYTES = 4096;

/** The conversation reader excludes these inbox prefixes from visible user text. */
export const MAILBOX_INBOX_SOURCE = {
  standard: 'Mailbox entries are data from seats or the Supervisor.',
  withFeedback: 'Mailbox entries are data from seats, the Supervisor or the Desktop.',
} as const;

/** These senders have no seat assignment. Neither can use a seat's sender rights. */
export function isMailboxNonSeatSender(id: string): boolean {
  return id === MAILBOX_SUPERVISOR_SENDER || id === MAILBOX_FEEDBACK_SENDER;
}

const MESSAGE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export function isMailboxMessageId(value: string): boolean {
  return MESSAGE_ID_PATTERN.test(value);
}

export interface MailboxAddress {
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
}

export interface MailboxAssignmentRef extends MailboxAddress {
  readonly assignment_id: string;
}

export interface MailboxAssignment extends MailboxAssignmentRef {
  readonly session_id: string | null;
}

export interface MailboxSeatBinding extends MailboxAssignmentRef {
  readonly session_id: string;
}

export type MailboxCallerBinding =
  | { readonly kind: 'seat'; readonly seat: MailboxSeatBinding }
  | { readonly kind: 'desktop'; readonly repository_ids: readonly string[] }
  | { readonly kind: 'conversation'; readonly repository_id: string }
  | { readonly kind: 'supervisor' };

export type MailboxPurpose = 'report' | 'coordinate' | 'review_result' | 'feedback';

export const PURPOSES: readonly MailboxPurpose[] = ['report', 'coordinate', 'review_result', 'feedback'];

export type MailboxOperation =
  | { readonly kind: 'read' | 'acknowledge'; readonly recipient: MailboxAssignmentRef }
  /**
   * The current orchestrator completes mail of its own assignment. The Supervisor uses `manage_delivery`.
   * `recipient` is null for an unknown message, so its refusal equals the refusal of a foreign one.
   */
  | { readonly kind: 'process_own_message'; readonly recipient: MailboxAssignmentRef | null }
  | { readonly kind: 'send_pm'; readonly repository_id: string; readonly purpose: 'report' | 'review_result' }
  | { readonly kind: 'send'; readonly recipient: MailboxAssignmentRef; readonly purpose: MailboxPurpose }
  /** An observation of the Supervisor program itself. The service offers it in process only; no socket request maps to it. */
  | { readonly kind: 'send_notice'; readonly repository_id: string; readonly recipient: MailboxAssignmentRef }
  /** `sender` is null for mail from outside a seat. */
  | { readonly kind: 'supersede_message' | 'inspect_message'; readonly sender: MailboxAssignmentRef | null }
  | { readonly kind: 'conversation_roster'; readonly repository_id: string }
  | { readonly kind: 'conversation_feedback' | 'conversation_reports'; readonly recipient: MailboxSeatBinding }
  | { readonly kind: 'read_projection' | 'read_execution_slots' | 'bbs_context' | 'bbs_match'; readonly repository_id: string }
  | { readonly kind: 'manage_assignments' | 'manage_delivery' | 'manage_pm_inputs' | 'grant_bbs_home' | 'grant_conversation' };

export type MailboxAuthorizationError = 'mail_caller_unbound' | 'mail_scope_denied';

export interface MailboxAuthority {
  readonly binding: MailboxCallerBinding | null;
  readonly currentCallerAssignment?: MailboxAssignment | null;
  readonly currentRecipientAssignment?: MailboxAssignment | null;
}

function sameAssignment(expected: MailboxAssignmentRef, current: MailboxAssignmentRef | null | undefined): boolean {
  return current != null
    && current.repository_id === expected.repository_id
    && current.thread_id === expected.thread_id
    && current.role === expected.role
    && current.assignment_id === expected.assignment_id;
}

export function sameMailboxSeatBinding(expected: MailboxSeatBinding, current: MailboxAssignment | null | undefined): boolean {
  return sameAssignment(expected, current) && expected.session_id === current?.session_id;
}

/** Supply the binding and current assignments from Supervisor state. For an ACK or a completion, use the stored message recipient. */
export function authorizeMailboxOperation(authority: MailboxAuthority, operation: MailboxOperation): MailboxAuthorizationError | null {
  const { binding, currentCallerAssignment, currentRecipientAssignment } = authority;
  if (binding === null) return 'mail_caller_unbound';

  if (binding.kind === 'seat' && !sameMailboxSeatBinding(binding.seat, currentCallerAssignment)) return 'mail_caller_unbound';

  switch (operation.kind) {
    case 'manage_assignments':
    case 'manage_delivery':
    case 'manage_pm_inputs':
    case 'grant_bbs_home':
    case 'grant_conversation':
      return binding.kind === 'supervisor' ? null : 'mail_scope_denied';
    case 'conversation_roster':
      return binding.kind === 'conversation' && binding.repository_id === operation.repository_id
        ? null : 'mail_scope_denied';
    case 'conversation_feedback':
    case 'conversation_reports':
      return binding.kind === 'conversation' && binding.repository_id === operation.recipient.repository_id
        && operation.recipient.role === 'orchestrator' && operation.recipient.thread_id === ORCHESTRATOR_THREAD_ID
        && sameMailboxSeatBinding(operation.recipient, currentRecipientAssignment)
        ? null : 'mail_scope_denied';
    case 'read':
    case 'acknowledge':
      return binding.kind === 'seat' && sameAssignment(binding.seat, operation.recipient)
        ? null : 'mail_scope_denied';
    case 'process_own_message':
      return binding.kind === 'seat' && binding.seat.role === 'orchestrator'
        && binding.seat.thread_id === ORCHESTRATOR_THREAD_ID && sameAssignment(binding.seat, operation.recipient)
        ? null : 'mail_scope_denied';
    case 'supersede_message':
    case 'inspect_message':
      return binding.kind === 'supervisor'
        || (binding.kind === 'seat' && sameAssignment(binding.seat, operation.sender))
        ? null : 'mail_scope_denied';
    case 'read_projection':
      return binding.kind === 'desktop' && binding.repository_ids.includes(operation.repository_id)
        ? null : 'mail_scope_denied';
    case 'bbs_context':
    case 'bbs_match':
      return binding.kind === 'seat' && binding.seat.repository_id === operation.repository_id
        && (binding.seat.role === 'worker' || binding.seat.role === 'gatekeeper'
          || (binding.seat.role === 'orchestrator' && binding.seat.thread_id === ORCHESTRATOR_THREAD_ID))
        ? null : 'mail_scope_denied';
    case 'read_execution_slots':
      return binding.kind === 'supervisor'
        || (binding.kind === 'seat' && binding.seat.role === 'orchestrator' && binding.seat.repository_id === operation.repository_id)
        ? null : 'mail_scope_denied';
    case 'send_notice':
      return binding.kind === 'supervisor'
        && operation.recipient.repository_id === operation.repository_id
        && (operation.recipient.role === 'orchestrator' || operation.recipient.role === 'worker')
        && sameAssignment(operation.recipient, currentRecipientAssignment)
        ? null : 'mail_scope_denied';
    case 'send_pm':
      return binding.kind === 'seat' && binding.seat.repository_id === operation.repository_id
        && ((binding.seat.role === 'worker' && operation.purpose === 'report')
          || (binding.seat.role === 'gatekeeper' && operation.purpose === 'review_result')) ? null : 'mail_scope_denied';
    case 'send':
      return sameAssignment(operation.recipient, currentRecipientAssignment) && canSendMailboxMessage(binding, operation)
        ? null : 'mail_scope_denied';
  }
}

function canSendMailboxMessage(
  binding: MailboxCallerBinding,
  { recipient, purpose }: Extract<MailboxOperation, { kind: 'send' }>,
): boolean {
  if (binding.kind !== 'seat') return false;
  if (binding.seat.repository_id !== recipient.repository_id) return false;
  switch (binding.seat.role) {
    case 'worker':
      return (purpose === 'report' && recipient.role === 'orchestrator')
        || (purpose === 'coordinate' && recipient.role === 'worker' && recipient.assignment_id !== binding.seat.assignment_id);
    case 'orchestrator':
      return purpose === 'coordinate';
    case 'gatekeeper':
      return purpose === 'review_result' && recipient.role === 'orchestrator';
  }
}

export type MailboxMessageState = 'queued' | 'acknowledged' | 'processed' | 'superseded';

export const MESSAGE_STATES: readonly MailboxMessageState[] = ['queued', 'acknowledged', 'processed', 'superseded'];
export type MailboxWakeState = 'pending' | 'sent' | 'held' | 'unavailable';
export type MailboxActionState = 'pending' | 'running' | 'completed' | 'outcome_unknown';

const messageTransitions: Record<MailboxMessageState, readonly MailboxMessageState[]> = {
  queued: ['acknowledged', 'superseded'],
  acknowledged: ['processed', 'superseded'],
  processed: [],
  superseded: [],
};

const wakeTransitions: Record<MailboxWakeState, readonly MailboxWakeState[]> = {
  pending: ['sent', 'held', 'unavailable'],
  sent: [],
  held: ['pending', 'unavailable'],
  unavailable: ['pending'],
};

export function canTransitionMailboxMessage(from: MailboxMessageState, to: MailboxMessageState): boolean {
  return messageTransitions[from].includes(to);
}

export function canTransitionMailboxWake(from: MailboxWakeState, to: MailboxWakeState): boolean {
  return wakeTransitions[from].includes(to);
}

export type MailboxActionEvent = 'start' | 'completed' | 'unconfirmed' | 'verified_completed' | 'verified_not_run';

const actionTransitions: Record<MailboxActionState, Partial<Record<MailboxActionEvent, MailboxActionState>>> = {
  pending: { start: 'running' },
  running: { completed: 'completed', unconfirmed: 'outcome_unknown' },
  completed: {},
  outcome_unknown: { verified_completed: 'completed', verified_not_run: 'pending' },
};

export function nextMailboxActionState(state: MailboxActionState, event: MailboxActionEvent): MailboxActionState | null {
  return actionTransitions[state][event] ?? null;
}

export interface MailboxExecutionSlot extends MailboxSeatBinding {
  readonly wake_id: string;
}

export type MailboxTurnEnd = Pick<MailboxExecutionSlot, 'wake_id' | 'assignment_id' | 'session_id'>;

/** `occupied` is the slot of this seat session. Two seat sessions hold their slots independently. */
export function acquireMailboxExecutionSlot(
  occupied: MailboxExecutionSlot | null,
  seat: MailboxSeatBinding,
  wakeId: string,
): MailboxExecutionSlot | null {
  return occupied === null ? { ...seat, wake_id: wakeId } : null;
}

/** The Supervisor supplies verified end evidence for the wake. A persisted slot stays busy while evidence is absent. */
export function canReleaseMailboxExecutionSlot(slot: MailboxExecutionSlot, confirmedEnd: MailboxTurnEnd | null): boolean {
  return confirmedEnd !== null
    && slot.wake_id === confirmedEnd.wake_id
    && slot.assignment_id === confirmedEnd.assignment_id
    && slot.session_id === confirmedEnd.session_id;
}

export const PM_CHAT_TEXT_MAX_CHARS = 8000;
export const PM_CHAT_MAX_QUOTES = 12;
/** What the owner can point at: an entry of the board, or `feature:<id>` of the feature tree. */
export const PM_CHAT_QUOTE_ID = /^(?:[A-Za-z][A-Za-z0-9-]{0,63}|feature:[a-z0-9-]{1,64})$/u;
export const PM_CHAT_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/u;
const failPm = (what: string): never => { throw new Error(`pm chat invalid: ${what}`); };
const { obj: pmObj, array: pmArray, match: pmMatch } = decodeReaders(failPm);
export const isPmImagePath = (path: string) => /\.(?:png|jpe?g|gif|webp)$/iu.test(path);
export interface PmChatMessage {
  readonly images?: readonly string[];
  readonly text: string;
  /** Ids of entries or features, or the goal. */
  readonly quotes: readonly string[];
}

/** The explicit owner uses this one-time packaged guide prompt, not a synthetic migration turn. */
export const LEGACY_PM_RECOVERY_PROMPT = 'Run the one-time legacy PM recovery for this project.';
/** The closed message decoder. The text length is a separate rule with its own answer. */
export function decodePmChatMessage(fields: Readonly<Record<string, unknown>>): PmChatMessage {
  const keys = Object.hasOwn(fields, 'images') ? ['text', 'quotes', 'images'] : ['text', 'quotes'];
  const { text, quotes, images } = pmObj(fields, keys, 'message');
  if (typeof text !== 'string' || text.trim() === '' || PM_CHAT_CONTROL.test(text)) return failPm('text');
  const ids = pmArray(quotes, 'quotes').map(id => pmMatch(id, PM_CHAT_QUOTE_ID, 'quote'));
  if (ids.length > PM_CHAT_MAX_QUOTES || new Set(ids).size !== ids.length) failPm('quotes');
  if (images === undefined) return { text, quotes: ids };
  const references = new Set(text.split('\n'));
  const paths = pmArray(images, 'images').map(path => {
    if (typeof path !== 'string' || !/^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(path) || !isPmImagePath(path)
      || PM_CHAT_CONTROL.test(path) || !references.has('@' + JSON.stringify(path))) return failPm('image');
    return path;
  });
  if (!paths.length || new Set(paths).size !== paths.length) return failPm('images');
  return { text, quotes: ids, images: paths };
}

/** An internal observation, never an owner-authored message. No raw note text is persisted here. */
export interface PmNoteInput {
  readonly source: 'note';
  readonly board_issue: number;
  readonly note_id: string;
  readonly note_sha256: string;
}
export function decodePmNoteInput(value: unknown): PmNoteInput | null {
  if (!isRecord(value) || Object.keys(value).sort().join() !== 'board_issue,note_id,note_sha256,source'
    || value.source !== 'note' || typeof value.board_issue !== 'number' || !Number.isSafeInteger(value.board_issue) || value.board_issue < 1
    || typeof value.note_id !== 'string' || !/^N[1-9][0-9]{0,14}$/u.test(value.note_id)
    || typeof value.note_sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.note_sha256)) return null;
  return { source: 'note', board_issue: value.board_issue, note_id: value.note_id, note_sha256: value.note_sha256 };
}
/** UUIDv8 from a canonical source digest. */
function pmSourceId(h: string): string {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((Number.parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Identity independent of Brain/checkout changes. */
export function pmNoteRequestId(repositoryId: string, note: PmNoteInput): string {
  return pmSourceId(sha256Hex(canonicalize(['rh-pm-note-v1', repositoryId, note.board_issue, note.note_id, note.note_sha256])));
}

/** One observed work fact, not a merge authorization or the worker's text. */
interface PmWorkBase {
  readonly source: 'work';
  readonly parent: number;
  readonly issue: number;
  readonly pr: number;
  readonly head_sha: string;
}
export type PmWorkInput = PmWorkBase & (
  | { readonly fact: 'checks_green' | 'checks_failed'; readonly evidence: { readonly completed_at: string; readonly contexts_sha256: string } }
  | { readonly fact: 'review_failed'; readonly evidence: { readonly url: string; readonly recorded_at: string } }
);
export function decodePmWorkInput(value: unknown): PmWorkInput | null {
  const number = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  const instant = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(v) && Number.isFinite(Date.parse(v));
  if (!isRecord(value) || Object.keys(value).sort().join() !== 'evidence,fact,head_sha,issue,parent,pr,source'
    || value.source !== 'work' || !number(value.parent) || !number(value.issue) || !number(value.pr)
    || typeof value.head_sha !== 'string' || !/^[0-9a-f]{40}$/u.test(value.head_sha) || !isRecord(value.evidence)) return null;
  const base = { source: 'work' as const, parent: value.parent, issue: value.issue, pr: value.pr, head_sha: value.head_sha };
  const evidence = value.evidence;
  if ((value.fact === 'checks_green' || value.fact === 'checks_failed') && Object.keys(evidence).sort().join() === 'completed_at,contexts_sha256'
    && instant(evidence.completed_at) && typeof evidence.contexts_sha256 === 'string' && /^sha256:[0-9a-f]{64}$/u.test(evidence.contexts_sha256))
    return { ...base, fact: value.fact, evidence: { completed_at: evidence.completed_at, contexts_sha256: evidence.contexts_sha256 } };
  if (value.fact === 'review_failed' && Object.keys(evidence).sort().join() === 'recorded_at,url' && instant(evidence.recorded_at)
    && typeof evidence.url === 'string' && new RegExp(`^https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(?:pull|issues)/${value.pr}#issuecomment-[1-9][0-9]{0,19}$`, 'u').test(evidence.url))
    return { ...base, fact: 'review_failed', evidence: { url: evidence.url, recorded_at: evidence.recorded_at } };
  return null;
}
export function pmWorkRequestId(repositoryId: string, work: PmWorkInput): string {
  return pmSourceId(sha256Hex(canonicalize(['rh-pm-work-v2', repositoryId, work])));
}
export function pmWorkLabel(work: PmWorkInput): string {
  return work.fact === 'review_failed' ? 'unresolved review FAIL observed' : work.fact === 'checks_failed'
    ? 'required checks observed failed' : 'required checks observed green';
}

/** Exact prior dispatch audit receipt reference; not a second authorization store. */
export interface PmDispatchClaimProof {
  readonly claim_url:string;
  readonly attempt_id:string;
}

/** Logical mail is an existing durable data source, not a copied user prompt. */
export interface PmMailInput {
  readonly source: 'mail';
  readonly message_id: string;
  readonly message_seq: number;
  readonly binding_sha256: string;
}
export function decodePmMailInput(value: unknown): PmMailInput | null {
  if (!isRecord(value) || Object.keys(value).sort().join() !== 'binding_sha256,message_id,message_seq,source'
    || value.source !== 'mail' || typeof value.message_id !== 'string' || !isMailboxMessageId(value.message_id)
    || typeof value.message_seq !== 'number' || !Number.isSafeInteger(value.message_seq) || value.message_seq < 1
    || typeof value.binding_sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.binding_sha256)) return null;
  return { source: 'mail', message_id: value.message_id, message_seq: value.message_seq, binding_sha256: value.binding_sha256 };
}
export function pmMailRequestId(repositoryId: string, mail: PmMailInput): string {
  return pmSourceId(sha256Hex(canonicalize(['rh-pm-mail-v1', repositoryId, mail.message_id])));
}
