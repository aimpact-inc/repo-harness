import { askQuestionMessageId, isQuestionIdentifier } from '../../core/board/attention-inbox/ask-question';
import type { PmCanonicalWorkObservation } from '../../core/board/pm-work-observation';
import { decodePmApprovalOffer, decodePmApprovalReceipt, matchesPmApprovalTarget, type PmApprovalOffer, type PmApprovalReceipt, type PmApprovalTarget } from '../../core/board/pm-native-approval';
import { Database } from 'bun:sqlite';
import { decodePmGoalInput } from '../../core/board/pm-goal-input';
import { canonicalize } from '../../core/evidence/canonical-json';
import { cancelledPmInput, decodePmInputSettlement, decodePmReceiptSettlement, matchesPmStopTarget, unknownPmInput, legacyPmPending, decodePmCutoverReceipt, type PmCutoverPreview, type PmCutoverReceipt, type PmStopTarget, type PmInputSettlement, type PmInputState, type PmInputBlockedReason, type PmInputReceipt, type PmThreadView, type PmMailboxRouteStatus, type PmRegisteredWorkerDirectory } from '../../core/board/pm-input-result';
import { decodePmUnknownDispositionTarget, decodePmUnknownDispositionReceipt, PM_UNKNOWN_DISPOSITION, type PmUnknownDispositionTarget, type PmUnknownDispositionReceipt, type PmUnknownDispositionPreview } from '../../core/board/pm-input-result';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { isRecord } from '../../core/evidence/is-record';
import { publicPmText } from '../../core/security/public-board-text';
import type { BbsCountsV1 } from '../../core/board/bbs';
import {
  mailboxThreadRef,
  LEGACY_PM_RECOVERY_PROMPT,
  decodePmChatMessage,
  decodePmMailInput,
  pmMailRequestId,
  type PmMailInput,
  isMailboxMessageId,
  decodePmNoteInput,
  decodePmWorkInput, pmWorkLabel,
  pmWorkRequestId, sameMailboxSeatBinding,
  type PmWorkInput,
  pmNoteRequestId,
  type PmNoteInput,
  isMailboxNonSeatSender,
  nextMailboxActionState,
  type MailboxActionEvent,
  type MailboxActionState,
  type MailboxAssignment,
  type MailboxAssignmentRef,
  type MailboxExecutionSlot,
  type MailboxMessageState,
  type MailboxPurpose,
  type MailboxSeatBinding,
  type MailboxSeatRole,
  type MailboxWakeState,
} from '../../core/board/mailbox';
import type {
  MailboxHost,
  MailboxWakeMode,
  MailboxWakeReason,
  MailboxWakeSubmission,
} from '../../core/board/mailbox-wake';

interface MailboxMessageMetadata {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly recipient: MailboxAssignmentRef;
  readonly purpose: MailboxPurpose;
  readonly state: MailboxMessageState;
  readonly created_at: string;
}

export interface MailboxMessageRecord extends MailboxMessageMetadata {
  readonly sender_session_id: string;
  readonly recipient_session_id: string;
  readonly body: string;
}

export type MailboxWakeRecordState = MailboxWakeState | 'closed';

export interface MailboxInboxMessageRecord extends MailboxMessageMetadata {
  readonly sender_role: MailboxSeatRole | null;
  readonly sender_thread_id: string | null;
}

export type MailboxReadMessageRecord = MailboxMessageRecord & MailboxInboxMessageRecord;

export interface MailboxWorkerThread {
  readonly hc_address: string;
  readonly thread_id: string;
}

/** A worker report without its body. */
interface PmMessageMetadata {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly sender_session_id: string;
  readonly sender_role: 'worker' | 'gatekeeper';
  readonly sender_thread_id: string;
  readonly recipient: { readonly kind: 'pm_inbox'; readonly repository_id: string };
  readonly purpose: 'report' | 'review_result';
  /** Immutable canonical question identity; null is an ordinary report or review result. */
  readonly question_id:string|null;
  readonly state: 'queued' | 'processed';
  readonly created_at: string;
  readonly pm_input_request_id: string | null;
}
/** The retired receipt keeps identity but never presents an erased body as empty text. */
export type MailboxPmMessageRecord = PmMessageMetadata & (
  { readonly body:string; readonly body_retired_at?:never }
  | { readonly body:null; readonly body_retired_at:string; readonly question_id:null;
      readonly state:'processed'; readonly pm_input_request_id:string }
);
type PmMessageWithBody = PmMessageMetadata & { readonly body:string };
interface PmInboxMessageRow extends Omit<PmMessageMetadata, 'recipient'> {
  readonly recipient_repository_id: string;
  readonly body:string|null;
  readonly body_retired_at:string|null;
  readonly retired_binding_sha256:string|null;
  readonly retired_metadata_sha256:string|null;
}
interface PmInboxRoute { readonly repository_id: string; readonly repo_key: string; readonly activated_at: string; readonly legacy_recovery_pending:0|1 }
export interface InsertPmMessageInput {
  readonly message_id: string;
  readonly sender: MailboxSeatBinding;
  readonly repository_id: string;
  readonly purpose: 'report' | 'review_result';
  readonly body: string;
  readonly question_id?:string|null;
  readonly created_at: string;
}

export interface MailboxWorkerReport {
  readonly message_id: string;
  readonly thread_id: string;
  readonly created_at: string;
}

export interface MailboxInboxPage {
  readonly messages: readonly MailboxInboxMessageRecord[];
  readonly cursor: number;
  readonly has_more: boolean;
}

export interface MailboxWakeRecord {
  readonly wake_id: string;
  readonly message_id: string;
  readonly seq: number;
  readonly seat: MailboxSeatBinding;
  readonly state: MailboxWakeRecordState;
  readonly mode: MailboxWakeMode;
  readonly reason: MailboxWakeReason | null;
  readonly submission: MailboxWakeSubmission;
  readonly attempts: number;
  readonly retry_at: number | null;
  readonly turn_base: number | null;
  readonly created_at: string;
}

export interface MailboxAssignmentTarget {
  readonly seat: MailboxSeatBinding;
  readonly host: MailboxHost | null;
  readonly native_session_id: string | null;
  readonly hc_address: string | null;
}

export interface MailboxQueuedSeat extends MailboxAssignmentTarget {
  readonly message_id: string;
  readonly max_seq: number;
}

export interface MailboxQueuedBatch {
  readonly message_id: string;
  readonly max_seq: number;
}

export interface MailboxActionRecord {
  readonly action_id: string;
  readonly state: MailboxActionState;
}

/**
 * The relaunch of one assignment as a business action. An active record refuses new mail for the assignment, because the
 * registration of its successor would supersede that mail. `unconfirmed` records a relaunch that ended without proof of its
 * result. `cancel` needs proof that the exit command was not typed. It keeps a reservation of an earlier attempt and an
 * unknown outcome.
 */
export type MailboxRelaunchReservation =
  | { readonly status: 'reserved'; readonly unconfirmed: () => void; readonly cancel: () => void }
  | { readonly status: 'refused'; readonly reason: string };

const relaunchActionId = (assignmentId: string): string => `relaunch:${assignmentId}`;

export interface MailboxDispatcherErrorRecord {
  readonly code: string;
  readonly at: string;
}

export interface MailboxDeliverySnapshot {
  readonly wakes: readonly MailboxWakeRecord[];
  readonly actions: readonly MailboxActionRecord[];
  readonly slots: readonly MailboxExecutionSlot[];
  readonly messages: readonly MailboxMessageRecord[];
  readonly last_dispatcher_error: MailboxDispatcherErrorRecord | null;
}

interface AssignmentRow {
  readonly assignment_id: string;
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly session_id: string;
  readonly status: 'active' | 'replaced';
  readonly host: MailboxHost | null;
  readonly native_session_id: string | null;
  readonly hc_address: string | null;
}

interface MessageMetadataRow {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly recipient_repository_id: string;
  readonly recipient_thread_id: string;
  readonly recipient_role: MailboxSeatRole;
  readonly recipient_assignment_id: string;
  readonly purpose: MailboxPurpose;
  readonly state: MailboxMessageState;
  readonly created_at: string;
}

interface MessageRow extends MessageMetadataRow {
  readonly sender_session_id: string;
  readonly recipient_session_id: string;
  readonly body: string;
}

type InboxMessageRow = MessageMetadataRow & Pick<MailboxInboxMessageRecord, 'sender_role' | 'sender_thread_id'>;
type ReadMessageRow = MessageRow & InboxMessageRow;

interface WakeRow {
  readonly wake_id: string;
  readonly message_id: string;
  readonly seq: number;
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly state: MailboxWakeRecordState;
  readonly mode: MailboxWakeMode;
  readonly reason: MailboxWakeReason | null;
  readonly submission: MailboxWakeSubmission;
  readonly attempts: number;
  readonly retry_at: number | null;
  readonly turn_base: number | null;
  readonly created_at: string;
}

interface ActionRow {
  readonly action_id: string;
  readonly state: MailboxActionState;
}

interface SlotRow {
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly wake_id: string;
}

export const MAILBOX_SCHEMA_VERSION = 2;
export const MAILBOX_BUSY_TIMEOUT_MS = 2_000;

export class MailboxStoreError extends Error {
  readonly code = 'mailbox_database_version_unsupported';

  constructor(readonly databasePath: string, readonly foundVersion: number) {
    super(`mailbox_database_version_unsupported: ${databasePath} has schema version ${foundVersion}; this daemon requires version ${MAILBOX_SCHEMA_VERSION}`);
    this.name = 'MailboxStoreError';
  }
}

const V1_MESSAGES = `CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  sender_assignment_id TEXT NOT NULL,
  sender_session_id TEXT NOT NULL,
  recipient_repository_id TEXT NOT NULL,
  recipient_thread_id TEXT NOT NULL,
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('worker', 'orchestrator', 'gatekeeper')),
  recipient_assignment_id TEXT NOT NULL,
  recipient_session_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('report', 'coordinate', 'review_result', 'feedback')),
  body TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'acknowledged', 'processed', 'superseded')),
  created_at TEXT NOT NULL
);
`;
const MESSAGES_SCHEMA = `CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  sender_assignment_id TEXT NOT NULL,
  sender_session_id TEXT NOT NULL,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('seat','pm_inbox')),
  recipient_repository_id TEXT NOT NULL,
  recipient_thread_id TEXT,
  recipient_role TEXT CHECK (recipient_role IS NULL OR recipient_role IN ('worker', 'orchestrator', 'gatekeeper')),
  recipient_assignment_id TEXT,
  recipient_session_id TEXT,
  pm_input_request_id TEXT,
  pm_question_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('report', 'coordinate', 'review_result', 'feedback')),
  body TEXT,
  body_retired_at TEXT,
  retired_binding_sha256 TEXT,
  retired_metadata_sha256 TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'acknowledged', 'processed', 'superseded')),
  created_at TEXT NOT NULL,
  CHECK ((recipient_kind='seat' AND recipient_thread_id IS NOT NULL AND recipient_role IS NOT NULL
    AND recipient_assignment_id IS NOT NULL AND recipient_session_id IS NOT NULL AND pm_input_request_id IS NULL)
    OR (recipient_kind='pm_inbox' AND recipient_thread_id IS NULL AND recipient_role IS NULL
    AND recipient_assignment_id IS NULL AND recipient_session_id IS NULL AND purpose IN ('report','review_result') AND state IN ('queued','processed'))),
  CHECK (recipient_kind='seat' OR state='queued' OR (state='processed' AND pm_input_request_id IS NOT NULL)),
  CHECK (pm_question_id IS NULL OR (recipient_kind='pm_inbox' AND purpose='report' AND body IS NOT NULL)),
  CHECK ((body IS NOT NULL AND body_retired_at IS NULL AND retired_binding_sha256 IS NULL AND retired_metadata_sha256 IS NULL)
    OR (body IS NULL AND recipient_kind='pm_inbox' AND pm_question_id IS NULL AND purpose IN ('report','review_result') AND state='processed' AND pm_input_request_id IS NOT NULL
        AND body_retired_at IS NOT NULL AND retired_binding_sha256 IS NOT NULL AND retired_metadata_sha256 IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS messages_pm_inbox_pending ON messages(recipient_repository_id,seq)
  WHERE recipient_kind='pm_inbox' AND state='queued' AND pm_input_request_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS messages_pm_input ON messages(recipient_repository_id,pm_input_request_id)
  WHERE recipient_kind='pm_inbox' AND pm_input_request_id IS NOT NULL;
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assignments (
  assignment_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'orchestrator', 'gatekeeper')),
  session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'replaced')),
  binding_key_digest TEXT UNIQUE,
  host TEXT CHECK (host IS NULL OR host IN ('claude', 'codex', 'pi', 'antigravity')),
  native_session_id TEXT,
  hc_address TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS assignments_active_address
  ON assignments(repository_id, thread_id, role) WHERE status = 'active';
${MESSAGES_SCHEMA}
CREATE TABLE IF NOT EXISTS pm_inboxes (
  repository_id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  activated_at TEXT NOT NULL,
  cutover_receipt TEXT,
  legacy_recovery_pending INTEGER NOT NULL DEFAULT 0 CHECK(legacy_recovery_pending IN (0,1))
);
CREATE TABLE IF NOT EXISTS wakes (
  wake_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  repository_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'orchestrator', 'gatekeeper')),
  assignment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'held', 'unavailable', 'closed')),
  mode TEXT NOT NULL CHECK (mode IN ('native', 'herdr_fallback', 'unavailable')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('native_wake_open', 'wake_mode_unavailable', 'turn_end_unobservable')),
  submission TEXT NOT NULL CHECK (submission IN ('not_attempted', 'submitting', 'submitted', 'failed', 'unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  turn_base INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS business_actions (
  action_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'outcome_unknown'))
);
CREATE TABLE IF NOT EXISTS execution_slots (
  assignment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'orchestrator', 'gatekeeper')),
  wake_id TEXT NOT NULL,
  PRIMARY KEY (assignment_id, session_id)
);
CREATE TABLE IF NOT EXISTS pm_inputs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id TEXT NOT NULL,
  pm_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  config_revision TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','unknown','deferred','cancelled')),
  attempt_id TEXT,
  created_at TEXT NOT NULL,
  settlement_json TEXT,
  retired_settlement_sha256 TEXT,
  retired_typed_quotes_json TEXT,
  settled_at TEXT,
  stop_requested_at TEXT,
  CHECK ((state IN ('completed','unknown','deferred','cancelled') AND settlement_json IS NOT NULL AND settled_at IS NOT NULL)
    OR (state NOT IN ('completed','unknown','deferred','cancelled') AND settlement_json IS NULL AND settled_at IS NULL)),
  UNIQUE(repository_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS pm_inputs_one_running
  ON pm_inputs(repository_id) WHERE state = 'running';
-- Native completion with confirmed owned cleanup is a factual milestone only.
-- Neither project effects nor canonical distillation are established by it.
CREATE TABLE IF NOT EXISTS pm_native_completions (
  seq INTEGER PRIMARY KEY REFERENCES pm_inputs(seq),
  repository_id TEXT NOT NULL,
  pm_id TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  config_revision TEXT NOT NULL,
  request_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  observed_at TEXT NOT NULL
);
-- One immutable owner disposition, not a replacement settlement.
CREATE TABLE IF NOT EXISTS pm_unknown_dispositions (
  seq INTEGER PRIMARY KEY REFERENCES pm_inputs(seq),
  operation_id TEXT NOT NULL UNIQUE,
  github TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  original_payload_sha256 TEXT NOT NULL,
  original_settlement_sha256 TEXT NOT NULL,
  decision_sha256 TEXT NOT NULL,
  receipt_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pm_native_approvals (
  relay_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  pm_id TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  input_request_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  config_revision TEXT NOT NULL,
  native_session_sha256 TEXT NOT NULL,
  native_request_sha256 TEXT NOT NULL,
  native_seq INTEGER NOT NULL,
  offer_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','deciding','answered','unknown','expired')),
  created_at TEXT NOT NULL,
  decision TEXT CHECK(decision IN ('allow_once','reject')),
  decided_at TEXT,
  answer_seq INTEGER,
  FOREIGN KEY(repository_id,input_request_id) REFERENCES pm_inputs(repository_id,request_id),
  UNIQUE(repository_id,input_request_id,attempt_id,native_session_sha256,native_request_sha256,native_seq)
);
CREATE INDEX IF NOT EXISTS pm_native_approvals_repo ON pm_native_approvals(repository_id,pm_id,created_at);
`;

const legacyMessageColumns = 'seq,message_id,sender_assignment_id,sender_session_id,recipient_repository_id,recipient_thread_id,recipient_role,recipient_assignment_id,recipient_session_id,purpose,body,state,created_at';
const normalizeSql = (sql: string) => sql.replace(/IF NOT EXISTS /gu, '').replace(/;\s*$/u, '').replace(/\s+/gu, ' ').trim();

/** The only released v1 message table. Preserve every row, exact sequence high-water and all other tables. */
function upgradeV1Messages(db: Database, databasePath: string): void {
  const sql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages'").get()?.sql;
  const auxiliaries = db.query<{ name: string; sql: string | null }, []>("SELECT name,sql FROM sqlite_master WHERE tbl_name='messages' AND type IN ('index','trigger')").all();
  if (!sql || normalizeSql(sql) !== normalizeSql(V1_MESSAGES) || auxiliaries.length !== 1
    || auxiliaries[0]?.name !== 'sqlite_autoindex_messages_1' || auxiliaries[0]?.sql !== null) throw new MailboxStoreError(databasePath, 1);
  for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const refs = db.query<{ table: string }, [string]>('SELECT "table" FROM pragma_foreign_key_list(?)').all(name);
    if (refs.some(ref => ref.table === 'messages')) throw new MailboxStoreError(databasePath, 1);
  }
  const oldSeq = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='messages'").get()?.seq ?? null;
  const count = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM messages').get()!.n;
  db.exec('ALTER TABLE messages RENAME TO rh_messages_v1');
  db.exec(MESSAGES_SCHEMA);
  db.exec(`INSERT INTO messages (${legacyMessageColumns},recipient_kind) SELECT ${legacyMessageColumns},'seat' FROM rh_messages_v1`);
  if (db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM messages').get()?.n !== count) throw new MailboxStoreError(databasePath, 1);
  db.exec('DROP TABLE rh_messages_v1');
  if (oldSeq !== null) {
    const current = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='messages'").get();
    if (current === null) db.query<null, [number]>("INSERT INTO sqlite_sequence(name,seq) VALUES('messages',?)").run(oldSeq);
    else if (current.seq < oldSeq) db.query<null, [number]>("UPDATE sqlite_sequence SET seq=? WHERE name='messages'").run(oldSeq);
  }
}

function seatFromAssignment(row: AssignmentRow): MailboxSeatBinding {
  return {
    repository_id: row.repository_id,
    thread_id: row.thread_id,
    role: row.role,
    assignment_id: row.assignment_id,
    session_id: row.session_id,
  };
}

function targetFromRow(row: AssignmentRow): MailboxAssignmentTarget {
  return {
    seat: seatFromAssignment(row),
    host: row.host ?? null,
    native_session_id: row.native_session_id ?? null,
    hc_address: row.hc_address ?? null,
  };
}

function messageMetadata(row: MessageMetadataRow): MailboxMessageMetadata {
  return {
    seq: row.seq,
    message_id: row.message_id,
    sender_assignment_id: row.sender_assignment_id,
    recipient: {
      repository_id: row.recipient_repository_id,
      thread_id: row.recipient_thread_id,
      role: row.recipient_role,
      assignment_id: row.recipient_assignment_id,
    },
    purpose: row.purpose,
    state: row.state,
    created_at: row.created_at,
  };
}

function messageFromRow(row: MessageRow): MailboxMessageRecord {
  return {
    ...messageMetadata(row),
    sender_session_id: row.sender_session_id,
    recipient_session_id: row.recipient_session_id,
    body: row.body,
  };
}

// Redispatch keeps the original sender row. Notices and ordinary feedback have no seat assignment.
const RECIPIENT_FIELDS = `m.seq, m.message_id, m.sender_assignment_id, s.role AS sender_role, s.thread_id AS sender_thread_id,
  m.recipient_repository_id, m.recipient_thread_id, m.recipient_role, m.recipient_assignment_id, m.purpose, m.state, m.created_at`;
const WITH_SENDER = `FROM messages m LEFT JOIN assignments s ON s.assignment_id = m.sender_assignment_id`;
const READ_MESSAGE = `SELECT ${RECIPIENT_FIELDS}, m.sender_session_id, m.recipient_session_id, m.body ${WITH_SENDER}`;

function senderAddress(row: InboxMessageRow) {
  if (!isMailboxNonSeatSender(row.sender_assignment_id) && row.sender_role === null) {
    throw new Error('mail_sender_assignment_missing');
  }
  return { sender_role: row.sender_role, sender_thread_id: row.sender_thread_id };
}

function inboxMessageFromRow(row: InboxMessageRow): MailboxInboxMessageRecord {
  return { ...messageMetadata(row), ...senderAddress(row) };
}

function readMessageFromRow(row: ReadMessageRow): MailboxReadMessageRecord {
  return { ...messageFromRow(row), ...senderAddress(row) };
}

const PM_MESSAGE_READ = `SELECT m.seq,m.message_id,m.sender_assignment_id,m.sender_session_id,s.role AS sender_role,s.thread_id AS sender_thread_id,
  m.recipient_repository_id,m.purpose,m.pm_question_id AS question_id,m.body,m.state,m.created_at,m.pm_input_request_id,m.body_retired_at,m.retired_binding_sha256,m.retired_metadata_sha256 FROM messages m
  JOIN assignments s ON s.assignment_id=m.sender_assignment_id AND s.repository_id=m.recipient_repository_id`;
/** Only the fields committed to the original source binding; mutable delivery status is not part of it. */
function pmSourceMetadata(message:PmMessageMetadata) {
  const {message_id,seq,sender_assignment_id,sender_session_id,sender_role,sender_thread_id,recipient,purpose,question_id,created_at}=message;
  return {message_id,seq,sender_assignment_id,sender_session_id,sender_role,sender_thread_id,recipient,purpose,question_id,created_at};
}
function pmMessageFromRow(row: PmInboxMessageRow): MailboxPmMessageRecord {
  const { recipient_repository_id,body,body_retired_at,retired_binding_sha256,retired_metadata_sha256,...rest } = row;
  if (!((rest.sender_role === 'worker' && rest.purpose === 'report') || (rest.sender_role === 'gatekeeper' && rest.purpose === 'review_result')))
    throw new Error('mail_pm_sender_unverified');
  if(rest.question_id!==null&&(!isQuestionIdentifier(rest.question_id)||rest.sender_role!=='worker'||rest.purpose!=='report'
    ||askQuestionMessageId(rest.question_id)!==rest.message_id||body===null))throw new Error('mail_pm_question_unverified');
  const metadata:PmMessageMetadata={...rest,recipient:{kind:'pm_inbox',repository_id:recipient_repository_id}};
  if(body!==null){
    if(body_retired_at!==null||retired_binding_sha256!==null||retired_metadata_sha256!==null)throw new Error('mail_pm_retirement_invalid');
    return {...metadata,body};
  }
  if(rest.question_id!==null||rest.state!=='processed'||rest.pm_input_request_id===null
    ||body_retired_at===null||!Number.isFinite(Date.parse(body_retired_at))||retired_binding_sha256===null
    ||!/^sha256:[0-9a-f]{64}$/u.test(retired_binding_sha256)
    ||retired_metadata_sha256!==sha256Prefixed(canonicalize(pmSourceMetadata(metadata))))throw new Error('mail_pm_retirement_invalid');
  return {...metadata,body:null,body_retired_at,question_id:null,state:'processed',pm_input_request_id:rest.pm_input_request_id};
}
function pmMailInput(message: PmMessageWithBody): PmMailInput {
  return { source: 'mail', message_id:message.message_id, message_seq:message.seq,
    binding_sha256:sha256Prefixed(canonicalize({...pmSourceMetadata(message),body:message.body})) };
}

function wakeFromRow(row: WakeRow): MailboxWakeRecord {
  return {
    wake_id: row.wake_id,
    message_id: row.message_id,
    seq: row.seq,
    seat: {
      repository_id: row.repository_id,
      thread_id: row.thread_id,
      role: row.role,
      assignment_id: row.assignment_id,
      session_id: row.session_id,
    },
    state: row.state,
    mode: row.mode,
    reason: row.reason ?? null,
    submission: row.submission,
    attempts: row.attempts ?? 0,
    retry_at: row.retry_at ?? null,
    turn_base: row.turn_base ?? null,
    created_at: row.created_at,
  };
}

function slotFromRow(row: SlotRow): MailboxExecutionSlot {
  return {
    repository_id: row.repository_id,
    thread_id: row.thread_id,
    role: row.role,
    assignment_id: row.assignment_id,
    session_id: row.session_id,
    wake_id: row.wake_id,
  };
}

export interface RegisterAssignmentInput {
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly host: MailboxHost | null;
  readonly native_session_id: string | null;
  readonly hc_address: string | null;
  readonly created_at: string;
}

export interface BindSessionTarget {
  readonly host?: MailboxHost | null;
  readonly hc_address?: string | null;
}

export interface InsertMessageInput {
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly sender_session_id: string;
  readonly recipient: MailboxSeatBinding;
  readonly purpose: MailboxPurpose;
  readonly body: string;
  readonly created_at: string;
}

export interface PmInputScope {
  readonly repository_id: string;
  readonly pm_id: string;
  readonly repo_key: string;
  readonly config_revision: string;
}
export interface PmInputRow extends PmInputScope {
  readonly seq: number;
  readonly request_id: string;
  readonly payload_sha256: string;
  readonly payload: string | null;
  readonly state: PmInputState;
  readonly attempt_id: string | null;
  readonly created_at: string;
  /** Internal receipt serialization; public receipts use the validated typed value. */
  readonly settlement_json: string | null;
  readonly retired_settlement_sha256: string | null;
  readonly retired_typed_quotes_json: string | null;
  readonly settled_at: string | null;
  readonly stop_requested_at: string | null;
}
/** Exact immutable observation; no authority to settle or retry a PM input. */
export type PmNativeCompletionIdentity = Pick<PmInputRow,
  'seq' | 'repository_id' | 'pm_id' | 'repo_key' | 'config_revision' | 'request_id' | 'attempt_id' | 'payload_sha256'>;
export interface PmNativeCompletionFact extends Omit<PmNativeCompletionIdentity, 'attempt_id'> {
  readonly attempt_id: string;
  readonly observed_at: string;
}

const samePmIdentity = (a: PmInputScope, b: PmInputScope): boolean =>
  a.repository_id === b.repository_id && a.pm_id === b.pm_id && a.repo_key === b.repo_key;
const samePmScope = (a: PmInputScope, b: PmInputScope): boolean =>
  samePmIdentity(a, b) && a.config_revision === b.config_revision;

interface PmApprovalRow {
  readonly relay_id: string; readonly repository_id: string; readonly pm_id: string; readonly repo_key: string;
  readonly input_request_id: string; readonly attempt_id: string; readonly config_revision: string;
  readonly native_session_sha256: string; readonly native_request_sha256: string; readonly native_seq: number; readonly offer_json: string;
  readonly state: PmApprovalReceipt['state']; readonly created_at: string; readonly decision: PmApprovalReceipt['decision'];
  readonly decided_at: string | null; readonly answer_seq: number | null;
}
function pmApprovalReceipt(row: PmApprovalRow): PmApprovalReceipt {
  const offer = decodePmApprovalOffer(JSON.parse(row.offer_json));
  if (!offer || offer.native_seq !== row.native_seq || offer.native_session_sha256 !== row.native_session_sha256 || offer.native_request_sha256 !== row.native_request_sha256) throw new Error('pm_approval_offer_invalid');
  const receipt = decodePmApprovalReceipt({ relay_id:row.relay_id, repository_id:row.repository_id, pm_id:row.pm_id, input_request_id:row.input_request_id,
    attempt_id:row.attempt_id, config_revision:row.config_revision, harness:offer.harness, model:offer.model, native_seq:offer.native_seq,
    action_sha256:offer.action_sha256, title:offer.title, details:offer.details, decisions:offer.decisions, state:row.state, created_at:row.created_at,
    decision:row.decision, decided_at:row.decided_at, answer_seq:row.answer_seq });
  if (!receipt) throw new Error('pm_approval_receipt_invalid');
  return receipt;
}

export class MailboxStore {
  private readonly db: Database;
  private dispatcherError: MailboxDispatcherErrorRecord | null = null;

  constructor(databasePath: string) {
    this.db = new Database(databasePath);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${MAILBOX_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;`);
      const version = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
      const tables = this.db.query<{ count: number }, []>(
        "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).get()?.count ?? 0;
      if (version === MAILBOX_SCHEMA_VERSION) {
        this.db.exec(SCHEMA);
      } else if (version === 1) {
        this.db.transaction(() => {
          upgradeV1Messages(this.db, databasePath);
          this.db.exec(SCHEMA);
          this.assertPmSchema();
          this.db.exec(`PRAGMA user_version = ${MAILBOX_SCHEMA_VERSION};`);
        })();
      } else if (version === 0 && tables === 0) {
        this.db.transaction(() => {
          this.db.exec(SCHEMA);
          this.db.exec(`PRAGMA user_version = ${MAILBOX_SCHEMA_VERSION};`);
        })();
      } else {
        this.db.close();
        throw new MailboxStoreError(databasePath, version);
      }
      this.assertPmSchema();
    } catch (error) {
      try { this.db.close(); } catch { /* the invalid database is already closed */ }
      throw error;
    }
  }

  private assertPmSchema(): void {
    // The released mailbox schema did not have pm_inputs. A database from an
    // earlier development draft cannot masquerade as one with settled evidence.
    const pmColumns = this.db.query<{ name: string }, []>('PRAGMA table_info(pm_inputs)').all();
    const inboxColumns=this.db.query<{name:string},[]>('PRAGMA table_info(pm_inboxes)').all();
    if(!['cutover_receipt','legacy_recovery_pending'].every(name=>inboxColumns.some(column=>column.name===name)))throw new Error('pm_cutover_schema_unsupported');
    const mailColumns=this.db.query<{name:string},[]>('PRAGMA table_info(messages)').all();
    if(!['body_retired_at','retired_binding_sha256','retired_metadata_sha256','pm_question_id'].every(name=>mailColumns.some(column=>column.name===name)))
      throw new Error('pm_mail_retirement_schema_unsupported');
    const pmSchema = this.db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pm_inputs'").get()?.sql;
    if (!pmColumns.some(column => column.name === 'settlement_json') || !pmColumns.some(column => column.name === 'settled_at') || !pmColumns.some(column => column.name === 'stop_requested_at')
    || !pmColumns.some(column => column.name === 'retired_settlement_sha256') || !pmColumns.some(column => column.name === 'retired_typed_quotes_json')
    || !pmSchema?.includes("'deferred'")) {
      throw new Error('pm_input_settlement_schema_unsupported');
    }
  }

  close(): void {
    this.db.close();
  }

  /** Called only by the Supervisor after acquiring its daemon lock. Uncertain effects cannot replay. */
  recoverPmInputs(): void {
    this.db.transaction(() => {
      this.db.exec("UPDATE pm_native_approvals SET state='expired' WHERE state='pending'; UPDATE pm_native_approvals SET state='unknown' WHERE state='deciding';");
      this.db.query<null, [string, string]>(
      "UPDATE pm_inputs SET state='unknown',settlement_json=?,settled_at=? WHERE state='running'",
    ).run(canonicalize(unknownPmInput('supervisor_restart')), new Date().toISOString());
    })();
  }

  private pmInput(repositoryId: string, requestId: string): PmInputRow | null {
    return this.db.query<PmInputRow, [string, string]>('SELECT * FROM pm_inputs WHERE repository_id=? AND request_id=?').get(repositoryId, requestId);
  }

  private pmApproval(relayId: string): PmApprovalRow | null {
    return this.db.query<PmApprovalRow,[string]>('SELECT * FROM pm_native_approvals WHERE relay_id=?').get(relayId);
  }
  private livePmApprovalInput(row: PmApprovalRow): boolean {
    const input = this.pmInput(row.repository_id,row.input_request_id);
    return input !== null && samePmScope(input,row) && input.state==='running' && input.attempt_id===row.attempt_id && input.stop_requested_at===null;
  }
  openPmApproval(claim: PmInputRow, relayId: string, offerValue: PmApprovalOffer, now = new Date().toISOString()): PmApprovalReceipt | null {
    const offer=decodePmApprovalOffer(offerValue);
    if (!offer || claim.attempt_id===null) return null;
    return this.db.transaction(() => {
      const current=this.pmInput(claim.repository_id,claim.request_id);
      if (!current || !samePmScope(current,claim) || current.seq!==claim.seq || current.state!=='running'
        || current.attempt_id!==claim.attempt_id || current.payload_sha256!==claim.payload_sha256 || current.stop_requested_at!==null) return null;
      const insert=this.db.query<null,[string,string,string,string,string,string,string,string,string,number,string,string]>(`INSERT OR IGNORE INTO pm_native_approvals
        (relay_id,repository_id,pm_id,repo_key,input_request_id,attempt_id,config_revision,native_session_sha256,native_request_sha256,native_seq,offer_json,state,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?)`).run(relayId,claim.repository_id,claim.pm_id,claim.repo_key,claim.request_id,claim.attempt_id!,claim.config_revision,
        offer.native_session_sha256,offer.native_request_sha256,offer.native_seq,canonicalize(offer),now);
      return insert.changes===1 ? pmApprovalReceipt(this.pmApproval(relayId)!) : null;
    })();
  }
  readPmApproval(scope: PmInputScope, relayId: string): PmApprovalReceipt | null {
    const row=this.pmApproval(relayId);
    return row && samePmIdentity(row,scope) ? pmApprovalReceipt(row) : null;
  }
  listPmApprovals(scope: PmInputScope): readonly PmApprovalReceipt[] {
    return this.db.query<PmApprovalRow,[string,string,string]>(`SELECT * FROM pm_native_approvals WHERE repository_id=? AND pm_id=? AND repo_key=?
      ORDER BY CASE WHEN state IN ('pending','deciding') THEN 0 ELSE 1 END,created_at DESC,native_seq DESC LIMIT 100`)
      .all(scope.repository_id,scope.pm_id,scope.repo_key).map(pmApprovalReceipt);
  }
  /** Compare and set exactly once, before the original live native callback can answer. */
  decidePmApproval(scope: PmInputScope, target: PmApprovalTarget, now = new Date().toISOString()): PmApprovalReceipt | null {
    return this.db.transaction(() => {
      const row=this.pmApproval(target.relay_id);
      if (!row || !samePmScope(row,scope) || row.state!=='pending' || !this.livePmApprovalInput(row) || !matchesPmApprovalTarget(pmApprovalReceipt(row),target)) return null;
      this.db.query<null,[string,string,string]>("UPDATE pm_native_approvals SET state='deciding',decision=?,decided_at=? WHERE relay_id=? AND state='pending'")
        .run(target.decision,now,target.relay_id);
      return pmApprovalReceipt(this.pmApproval(target.relay_id)!);
    })();
  }
  finishPmApproval(relayId: string, answerSeq: number | null): PmApprovalReceipt | null {
    return this.db.transaction(() => {
      const row=this.pmApproval(relayId);
      if (!row || row.state!=='deciding') return null;
      const exact=answerSeq!==null && Number.isSafeInteger(answerSeq) && answerSeq>row.native_seq;
      this.db.query<null,[string,number|null,string]>("UPDATE pm_native_approvals SET state=?,answer_seq=? WHERE relay_id=? AND state='deciding'").run(exact?'answered':'unknown',exact?answerSeq:null,relayId);
      return pmApprovalReceipt(this.pmApproval(relayId)!);
    })();
  }
  expirePmApproval(relayId: string): PmApprovalReceipt | null {
    const row=this.pmApproval(relayId);
    if (!row) return null;
    if (row.state==='pending'||row.state==='deciding') this.db.query<null,[string,string]>("UPDATE pm_native_approvals SET state=? WHERE relay_id=?").run(row.state==='pending'?'expired':'unknown',relayId);
    return pmApprovalReceipt(this.pmApproval(relayId)!);
  }

  private firstUnsettledPmInput(repositoryId: string): PmInputRow | null {
    let after=0;
    for(;;){
      const row=this.db.query<PmInputRow,[string,number]>(
        "SELECT * FROM pm_inputs WHERE repository_id=? AND seq>? AND state NOT IN ('completed','cancelled') ORDER BY seq LIMIT 1",
      ).get(repositoryId,after);
      if(!row||row.state!=='unknown'||!this.pmUnknownDisposition(row))return row;
      after=row.seq;
    }
  }

  /** Exact local claim/evidence only. UI/native owner authorization is separate. */
  private unknownDispositionCandidate(row:PmInputRow,github:string):PmUnknownDispositionPreview {
    try{
      if(row.state!=='unknown'||!row.attempt_id||row.payload===null||row.settlement_json===null||row.settled_at===null
        ||sha256Prefixed(row.payload)!==row.payload_sha256||!/^[-\w.]+\/[-\w.]+$/u.test(github))return {state:'unavailable',reason:'not_exact_head'};
      const raw:unknown=JSON.parse(row.payload);
      if(!isRecord(raw))return {state:'unavailable',reason:'source_unverified'};
      const note=decodePmNoteInput(raw),work=decodePmWorkInput(raw),goal=decodePmGoalInput(raw),mail=decodePmMailInput(raw);
      const validSource=note?pmNoteRequestId(row.repository_id,note)===row.request_id&&canonicalize(note)===row.payload
        :work?pmWorkRequestId(row.repository_id,work)===row.request_id&&canonicalize(work)===row.payload
          &&(work.fact!=='review_failed'||this.dispositionEvidenceMatches(github,[work.evidence.url]))
        :goal?canonicalize(goal)===row.payload&&this.dispositionEvidenceMatches(github,[goal.report])
        :mail?canonicalize(mail)===row.payload&&pmMailRequestId(row.repository_id,mail)===row.request_id
        :(()=>{const input=decodePmChatMessage(raw);return canonicalize(input)===row.payload&&input.text!==LEGACY_PM_RECOVERY_PROMPT;})();
      if(!validSource)return {state:'unavailable',reason:'source_unverified'};
      // A linked ordinary report may be abandoned without processing it.
      // Its exact original body/binding remains; a question needs its own answer receipt.
      const link=this.db.query<{n:number},[string,string]>("SELECT count(*) AS n FROM messages WHERE recipient_kind='pm_inbox' AND recipient_repository_id=? AND pm_input_request_id=?")
        .get(row.repository_id,row.request_id);
      if(mail){
        const linked=this.linkedPmMail(row);
        if(link?.n!==1||!linked||linked.body===null||linked.state!=='queued'||linked.question_id!==null
          ||!['report','review_result'].includes(linked.purpose)||this.pmInbox(row.repository_id)?.repo_key!==row.repo_key
          ||this.hasLegacyPmRecipient(row.repository_id))return {state:'unavailable',reason:'source_unverified'};
      }else if(link?.n!==0)return {state:'unavailable',reason:'source_unverified'};
      const settlement=decodePmInputSettlement(JSON.parse(row.settlement_json));
      if(settlement?.state!=='unknown'||canonicalize(settlement)!==row.settlement_json)return {state:'unavailable',reason:'not_exact_head'};
      const fact=this.readPmNativeCompletion(row);
      const cleanup_source=fact?'native_completion':settlement.cleanup==='confirmed'?'settlement_confirmed':null;
      if(!cleanup_source)return {state:'unavailable',reason:'cleanup_unverified'};
      const approvals=this.db.query<{relay_id:string;state:PmApprovalReceipt['state'];pm_id:string;repo_key:string;config_revision:string},[string,string,string]>(
        'SELECT relay_id,state,pm_id,repo_key,config_revision FROM pm_native_approvals WHERE repository_id=? AND input_request_id=? AND attempt_id=? ORDER BY relay_id',
      ).all(row.repository_id,row.request_id,row.attempt_id);
      if(approvals.some(item=>!['answered','expired'].includes(item.state)||item.pm_id!==row.pm_id||item.repo_key!==row.repo_key||item.config_revision!==row.config_revision))
        return {state:'unavailable',reason:'approval_unresolved'};
      return {state:'ready',cleanup_source,expected_sha256:sha256Prefixed(canonicalize({
        github:github.toLowerCase(),repository_id:row.repository_id,pm_id:row.pm_id,repo_key:row.repo_key,config_revision:row.config_revision,
        seq:row.seq,request_id:row.request_id,attempt_id:row.attempt_id,payload_sha256:row.payload_sha256,
        settlement_sha256:sha256Prefixed(row.settlement_json),settled_at:row.settled_at,cleanup_source,
        native_completion_observed_at:fact?.observed_at??null,approvals,
      }))};
    }catch{return {state:'unavailable',reason:'source_unverified'};}
  }

  private dispositionEvidenceMatches(github:string,evidence:readonly string[]):boolean {
    const prefix=`https://github.com/${github.toLowerCase()}/`;
    return evidence.every(ref=>ref.toLowerCase().startsWith(prefix)&&/^(?:(?:issues|pull)\/[1-9][0-9]{0,19}(?:#issuecomment-[1-9][0-9]{0,19})?|commit\/[0-9a-f]{40})$/u.test(ref.slice(prefix.length)));
  }

  private pmUnknownDisposition(row:PmInputRow):PmUnknownDispositionReceipt|null {
    try{
      if(row.state!=='unknown'||!row.settlement_json||!row.attempt_id)return null;
      const saved=this.db.query<{operation_id:string;github:string;expected_sha256:string;original_payload_sha256:string;original_settlement_sha256:string;decision_sha256:string;receipt_json:string},[number]>(
        'SELECT operation_id,github,expected_sha256,original_payload_sha256,original_settlement_sha256,decision_sha256,receipt_json FROM pm_unknown_dispositions WHERE seq=?',
      ).get(row.seq);
      if(!saved||saved.original_payload_sha256!==row.payload_sha256||saved.original_settlement_sha256!==sha256Prefixed(row.settlement_json))return null;
      const receipt=decodePmUnknownDispositionReceipt(JSON.parse(saved.receipt_json));
      const candidate=this.unknownDispositionCandidate(row,saved.github);
      if(!receipt||canonicalize(receipt)!==saved.receipt_json||receipt.operation_id!==saved.operation_id
        ||candidate.state!=='ready'||candidate.expected_sha256!==saved.expected_sha256||candidate.cleanup_source!==receipt.cleanup_source
        ||!this.dispositionEvidenceMatches(saved.github,receipt.evidence)||Date.parse(receipt.recorded_at)<Date.parse(row.settled_at!))return null;
      const target:PmUnknownDispositionTarget={kind:receipt.kind,effects_reconciled:true,evidence:receipt.evidence,recommendation:receipt.recommendation,
        target_request_id:row.request_id,expected_seq:row.seq,expected_config_revision:row.config_revision,expected_attempt_id:row.attempt_id,expected_sha256:saved.expected_sha256};
      return sha256Prefixed(canonicalize(target))===saved.decision_sha256?receipt:null;
    }catch{return null;}
  }

  previewPmUnknownDisposition(scope:PmInputScope,github:string,target:PmStopTarget):PmUnknownDispositionPreview {
    const row=this.firstUnsettledPmInput(scope.repository_id);
    if(!row||!samePmScope(row,scope)||row.request_id!==target.target_request_id||row.seq!==target.expected_seq
      ||row.config_revision!==target.expected_config_revision||row.attempt_id!==target.expected_attempt_id)return {state:'unavailable',reason:'not_exact_head'};
    return this.unknownDispositionCandidate(row,github);
  }

  /** Native owner port must independently verify current scope and explicit action. */
  disposePmUnknown(scope:PmInputScope,github:string,operationId:string,value:PmUnknownDispositionTarget,now=new Date().toISOString()):PmUnknownDispositionReceipt|null {
    const target=decodePmUnknownDispositionTarget(value);
    if(!target||!parseOperatorRequestId(operationId)||!Number.isFinite(Date.parse(now))||!this.dispositionEvidenceMatches(github,target.evidence))return null;
    return this.db.transaction(()=>{
      const row=this.pmInput(scope.repository_id,target.target_request_id);
      if(!row||!samePmScope(row,scope)||row.seq!==target.expected_seq||row.config_revision!==target.expected_config_revision
        ||row.attempt_id!==target.expected_attempt_id||row.state!=='unknown'||!row.settlement_json||!row.settled_at||Date.parse(now)<Date.parse(row.settled_at))return null;
      const decision_sha256=sha256Prefixed(canonicalize(target));
      const previous=this.db.query<{seq:number;decision_sha256:string;github:string},[string]>('SELECT seq,decision_sha256,github FROM pm_unknown_dispositions WHERE operation_id=?').get(operationId);
      if(previous)return previous.seq===row.seq&&previous.decision_sha256===decision_sha256&&previous.github===github.toLowerCase()?this.pmUnknownDisposition(row):null;
      if(this.firstUnsettledPmInput(scope.repository_id)?.seq!==row.seq)return null;
      const candidate=this.unknownDispositionCandidate(row,github);
      if(candidate.state!=='ready'||candidate.expected_sha256!==target.expected_sha256)return null;
      const receipt:PmUnknownDispositionReceipt={kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence:target.evidence,recommendation:target.recommendation,
        operation_id:operationId,recorded_at:now,cleanup_source:candidate.cleanup_source};
      const write=this.db.query<null,[number,string,string,string,string,string,string,string]>(
        'INSERT INTO pm_unknown_dispositions(seq,operation_id,github,expected_sha256,original_payload_sha256,original_settlement_sha256,decision_sha256,receipt_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      ).run(row.seq,operationId,github.toLowerCase(),target.expected_sha256,row.payload_sha256,sha256Prefixed(row.settlement_json),decision_sha256,canonicalize(receipt));
      if(write.changes!==1)return null;
      const recorded=this.pmUnknownDisposition(row);
      if(!recorded)throw new Error('pm_unknown_disposition_readback_failed');
      return recorded;
    })();
  }

  readPmUnknownDisposition(scope:PmInputScope,requestId:string,operationId:string):PmUnknownDispositionReceipt|null {
    const row=this.pmInput(scope.repository_id,requestId);
    if(!row||!samePmScope(row,scope))return null;
    const receipt=this.pmUnknownDisposition(row);
    return receipt?.operation_id===operationId?receipt:null;
  }

  /** Read-only reconciliation binds the entire decision, including the preview digest. */
  readExactPmUnknownDisposition(scope:PmInputScope,github:string,operationId:string,target:PmUnknownDispositionTarget):PmInputReceipt|null {
    const row=this.pmInput(scope.repository_id,target.target_request_id);
    if(!row||!samePmScope(row,scope)||row.seq!==target.expected_seq||row.config_revision!==target.expected_config_revision||row.attempt_id!==target.expected_attempt_id)return null;
    const saved=this.db.query<{decision_sha256:string;github:string},[number,string]>('SELECT decision_sha256,github FROM pm_unknown_dispositions WHERE seq=? AND operation_id=?').get(row.seq,operationId);
    if(!saved||saved.github!==github.toLowerCase()||saved.decision_sha256!==sha256Prefixed(canonicalize(target)))return null;
    const receipt=this.pmReceipt(row,scope);
    return receipt.disposition?.operation_id===operationId?receipt:null;
  }

  /** Explicit verified Supervisor cutover only. Never binds a native session or discards old unread mail. */
  activatePmInbox(scope: Pick<PmInputScope, 'repository_id' | 'repo_key'>, now = new Date().toISOString(), legacyRecoveryPending=false): boolean {
    return this.db.transaction(() => {
      const status = this.readPmMailboxRoute(scope);
      if (status.state === 'logical_active') return true;
      if (status.state !== 'logical_not_activated') return false;
      this.db.query<null, [string, string, string,number]>('INSERT INTO pm_inboxes(repository_id,repo_key,activated_at,legacy_recovery_pending) VALUES(?,?,?,?)')
        .run(scope.repository_id, scope.repo_key, now,legacyRecoveryPending?1:0);
      return true;
    })();
  }
  /** One exact owner-attested transition; no native process claim, no retirement of other facts. */
  private cutoverCandidate(scope:PmInputScope,quiescent:()=>boolean,
    evidence:(binding:{repository_id:string;session_id:string;hc_address:string|null})=>string|null) {
    const route=this.readPmMailboxRoute(scope);
    const refused=(reason:PmCutoverPreview['reason'])=>({preview:{route,reason,preview_sha256:null} satisfies PmCutoverPreview,binding:null});
    if(this.pmInbox(scope.repository_id)!==null||route.legacy_active!==1)return refused('legacy_route_not_exact');
    if(legacyPmPending({...route,legacy_active:0}))return refused('legacy_records_pending');
    const binding=this.db.query<AssignmentRow & {binding_key_digest:string|null},[string]>(
      "SELECT assignment_id,repository_id,thread_id,role,session_id,status,host,native_session_id,hc_address,binding_key_digest FROM assignments WHERE repository_id=? AND role='orchestrator' AND status='active'").get(scope.repository_id);
    if(!binding||binding.thread_id!=='orchestrator'||!binding.binding_key_digest)return refused('legacy_route_not_exact');
    if(!quiescent())return refused('restart_in_flight');
    const facts=evidence(binding);
    if(facts===null)return refused('legacy_input_pending_or_unknown');
    return {preview:{route,reason:'ready',preview_sha256:sha256Prefixed(canonicalize({scope,binding,route,facts}))} satisfies PmCutoverPreview,binding};
  }
  previewPmCutover(scope:PmInputScope,quiescent:()=>boolean,evidence:(binding:{repository_id:string;session_id:string;hc_address:string|null})=>string|null):PmCutoverPreview {
    return this.cutoverCandidate(scope,quiescent,evidence).preview;
  }
  readPmCutover(scope:PmInputScope,requestId:string,previewSha256:string):PmCutoverReceipt|null {
    const row=this.db.query<{cutover_receipt:string|null},[string,string]>(
      'SELECT cutover_receipt FROM pm_inboxes WHERE repository_id=? AND repo_key=?').get(scope.repository_id,scope.repo_key);
    if(!row?.cutover_receipt)return null;
    const receipt=decodePmCutoverReceipt(JSON.parse(row.cutover_receipt));
    if(!receipt)throw new Error('pm_cutover_receipt_invalid');
    return receipt.repository_id===scope.repository_id&&receipt.request_id===requestId&&receipt.preview_sha256===previewSha256?receipt:null;
  }
  attestPmCutover(scope:PmInputScope,requestId:string,previewSha256:string,quiescent:()=>boolean,
    evidence:(binding:{repository_id:string;session_id:string;hc_address:string|null})=>string|null,now=new Date().toISOString()):PmCutoverReceipt|null {
    return this.db.transaction(()=>{
      const replay=this.readPmCutover(scope,requestId,previewSha256);
      if(replay)return replay;
      const candidate=this.cutoverCandidate(scope,quiescent,evidence);
      if(!candidate.binding||candidate.preview.preview_sha256!==previewSha256)return null;
      const receipt:PmCutoverReceipt={state:'owner_attested',repository_id:scope.repository_id,request_id:requestId,preview_sha256:previewSha256,attested_at:now};
      if(!decodePmCutoverReceipt(receipt))return null;
      const result=this.db.query<null,[string]>("UPDATE assignments SET status='replaced',binding_key_digest=NULL WHERE assignment_id=? AND status='active'").run(candidate.binding.assignment_id);
      if(result.changes!==1)throw new Error('pm_cutover_binding_changed');
      this.db.query<null,[string,string,string,string]>('INSERT INTO pm_inboxes(repository_id,repo_key,activated_at,cutover_receipt,legacy_recovery_pending) VALUES(?,?,?,?,1)')
        .run(scope.repository_id,scope.repo_key,now,canonicalize(receipt));
      return receipt;
    })();
  }
  acceptPmCanonicalNote(scope:PmInputScope,note:PmNoteInput,now:string):PmInputReceipt|null{
    return this.db.transaction(()=>{
      const route=this.readPmMailboxRoute(scope);
      if(decodePmNoteInput(note)===null||route.state!=='logical_active'||route.legacy_recovery_pending===true)return null;
      return this.acceptPmInput(scope,pmNoteRequestId(scope.repository_id,note),canonicalize(note),now);
    })();
  }
  private legacyPmCounts(repositoryId: string): Omit<PmMailboxRouteStatus,'state'> {
    const counts = this.db.query<Omit<PmMailboxRouteStatus,'state'>,[string,string]>(`SELECT
      (SELECT COUNT(*) FROM assignments WHERE repository_id=?1 AND role='orchestrator' AND status='active') AS legacy_active,
      COUNT(CASE WHEN state='queued' THEN 1 END) AS legacy_queued,
      COUNT(CASE WHEN state='acknowledged' THEN 1 END) AS legacy_acknowledged,
      (SELECT COUNT(*) FROM execution_slots WHERE repository_id=?1 AND role='orchestrator') AS legacy_slots,
      (SELECT COUNT(*) FROM wakes WHERE repository_id=?1 AND role='orchestrator'
        AND (state!='closed' OR submission IN ('submitting','unknown'))) AS legacy_wakes,
      (SELECT COUNT(*) FROM business_actions b JOIN assignments a ON b.action_id=?2||a.assignment_id
        WHERE a.repository_id=?1 AND a.role='orchestrator' AND b.state IN ('running','outcome_unknown')) AS legacy_relaunches
      FROM messages WHERE recipient_repository_id=?1 AND recipient_kind='seat' AND recipient_role='orchestrator'`).get(repositoryId,relaunchActionId(''));
    if (counts === null) throw new Error('pm_mailbox_route_unreadable');
    return counts;
  }
  private hasLegacyPmRecipient(repositoryId: string): boolean {
    return legacyPmPending(this.legacyPmCounts(repositoryId));
  }
  /** This is the current durable route, not proof that a former native process stopped. */
  readPmMailboxRoute(scope: Pick<PmInputScope,'repository_id'|'repo_key'>): PmMailboxRouteStatus {
    const counts = this.legacyPmCounts(scope.repository_id);
    const current = this.pmInbox(scope.repository_id);
    const state = current !== null && current.repo_key !== scope.repo_key ? 'identity_mismatch'
      : legacyPmPending(counts) ? 'legacy_reconciliation_pending'
      : current !== null ? 'logical_active' : 'logical_not_activated';
    return {...counts,state,...(state==='logical_active'&&current?.legacy_recovery_pending===1?{legacy_recovery_pending:true as const}:{})};
  }
  pmInbox(repositoryId: string): PmInboxRoute | null {
    return this.db.query<PmInboxRoute, [string]>('SELECT repository_id,repo_key,activated_at,legacy_recovery_pending FROM pm_inboxes WHERE repository_id=?').get(repositoryId);
  }
  /** The existing logical recipient is the routing authority, including while its Brain is unavailable. */
  legacyPmAutomationAllowed(repositoryId: string): boolean {
    return this.pmInbox(repositoryId) === null;
  }
  messageRecipientKind(messageId: string): 'seat' | 'pm_inbox' | null {
    return this.db.query<{ recipient_kind: 'seat' | 'pm_inbox' }, [string]>('SELECT recipient_kind FROM messages WHERE message_id=?').get(messageId)?.recipient_kind ?? null;
  }
  private pmMessageRow(messageId:string):PmInboxMessageRow|null {
    return this.db.query<PmInboxMessageRow,[string]>(`${PM_MESSAGE_READ} WHERE m.recipient_kind='pm_inbox' AND m.message_id=?`).get(messageId);
  }
  findPmMessage(messageId: string): MailboxPmMessageRecord | null {
    const row=this.pmMessageRow(messageId);
    return row === null ? null : pmMessageFromRow(row);
  }
  /** Immutable sender evidence and global message idempotency survive worker redispatch and PM replacement. */
  insertPmMessage(input: InsertPmMessageInput): MailboxPmMessageRecord | null {
    return this.db.transaction(() => {
      const current = this.findActiveSeatByAssignmentId(input.sender.assignment_id);
      const questionId=input.question_id??null;
      if (questionId!==null&&(!isQuestionIdentifier(questionId)||input.purpose!=='report'||input.sender.role!=='worker'||input.message_id!==askQuestionMessageId(questionId)))return null;
      if (!isMailboxMessageId(input.message_id) || !current || current.repository_id !== input.repository_id
        || current.thread_id !== input.sender.thread_id || current.role !== input.sender.role || current.session_id !== input.sender.session_id
        || !((current.role === 'worker' && input.purpose === 'report') || (current.role === 'gatekeeper' && input.purpose === 'review_result'))
        || this.pmInbox(input.repository_id) === null || this.hasLegacyPmRecipient(input.repository_id)) return null;
      const prior = this.findPmMessage(input.message_id);
      if(prior!==null){
        if(prior.sender_assignment_id!==input.sender.assignment_id||prior.recipient.repository_id!==input.repository_id||prior.purpose!==input.purpose||prior.question_id!==questionId)return null;
        if(prior.body!==null)return prior.body===input.body?prior:null;
        const linked=this.pmInput(input.repository_id,prior.pm_input_request_id);
        if(!linked||linked.state!=='completed'||this.linkedPmMail(linked)===null)return null;
        const raw=this.pmMessageRow(prior.message_id);
        return raw?.retired_binding_sha256===pmMailInput({...prior,body:input.body}).binding_sha256?prior:null;
      }
      if (this.messageRecipientKind(input.message_id) !== null) return null;
      this.db.query<null,[string,string,string,string,string,string|null,string,string]>(`INSERT INTO messages
        (message_id,sender_assignment_id,sender_session_id,recipient_kind,recipient_repository_id,purpose,pm_question_id,body,state,created_at)
        VALUES (?,?,?,'pm_inbox',?,?,?,?,'queued',?)`).run(input.message_id,input.sender.assignment_id,input.sender.session_id,
          input.repository_id,input.purpose,questionId,input.body,input.created_at);
      return this.findPmMessage(input.message_id);
    })();
  }
  /** Atomic link to the one PM input, still unread. No copied body and no automatic re-admission after cancellation. */
  private intakePmMail(scope: PmInputScope, now: string): PmInputRow | null {
    if (this.pmInbox(scope.repository_id)?.repo_key !== scope.repo_key || this.hasLegacyPmRecipient(scope.repository_id)) return null;
    const row = this.db.query<PmInboxMessageRow, [string]>(`${PM_MESSAGE_READ} WHERE m.recipient_kind='pm_inbox'
      AND m.recipient_repository_id=? AND m.state='queued' AND m.pm_input_request_id IS NULL ORDER BY m.seq LIMIT 1`).get(scope.repository_id);
    if (row === null) return null;
    const message=pmMessageFromRow(row);
    if(message.body===null)throw new Error('mail_pm_retirement_invalid');
    const source=pmMailInput({...message,body:message.body});
    const requestId = pmMailRequestId(scope.repository_id, source), payload = canonicalize(source);
    if (this.pmInput(scope.repository_id, requestId) !== null) throw new Error('pm_mail_input_conflict');
    this.db.query<null, [string, string, string, string, string, string, string, string]>(`INSERT INTO pm_inputs
      (repository_id,pm_id,request_id,repo_key,config_revision,payload_sha256,payload,state,created_at) VALUES(?,?,?,?,?,?,?,'queued',?)`)
      .run(scope.repository_id, scope.pm_id, requestId, scope.repo_key, scope.config_revision, sha256Prefixed(payload), payload, now);
    this.db.query<null, [string, number]>('UPDATE messages SET pm_input_request_id=? WHERE seq=?').run(requestId, message.seq);
    return this.pmInput(scope.repository_id, requestId);
  }
  private linkedPmMail(row: PmInputRow): MailboxPmMessageRecord | null {
    if (row.payload === null || sha256Prefixed(row.payload) !== row.payload_sha256) return null;
    let source: PmMailInput | null;
    try { source = decodePmMailInput(JSON.parse(row.payload)); } catch { return null; }
    if (source === null || pmMailRequestId(row.repository_id, source) !== row.request_id) return null;
    const raw=this.pmMessageRow(source.message_id);
    if(raw===null)return null;
    const message=pmMessageFromRow(raw);
    if(message.pm_input_request_id!==row.request_id||message.recipient.repository_id!==row.repository_id||message.seq!==source.message_seq)return null;
    if(message.body===null){
      if(row.state!=='completed'||row.retired_settlement_sha256===null||row.settlement_json===null||row.settled_at===null
        ||!/^sha256:[0-9a-f]{64}$/u.test(row.retired_settlement_sha256)||raw.retired_binding_sha256!==source.binding_sha256)return null;
      const receipt=decodePmReceiptSettlement(JSON.parse(row.settlement_json));
      return receipt?.state==='completed'&&receipt.reply===null&&receipt.distillation.kind==='verified'
        &&canonicalize(receipt)===row.settlement_json&&Date.parse(message.body_retired_at)>=Date.parse(row.settled_at)?message:null;
    }
    return canonicalize(pmMailInput({...message,body:message.body}))===row.payload?message:null;
  }
  /** In-process exact active claim only; recipient data is not exported by seat RPCs. */
  readPmMailForClaim(scope: PmInputScope, requestId: string, attemptId: string, payloadSha256: string): Extract<MailboxPmMessageRecord,{body:string}> | null {
    const row = this.pmInput(scope.repository_id, requestId);
    if (!row || row.state !== 'running' || !samePmScope(row, scope) || row.attempt_id !== attemptId || row.payload_sha256 !== payloadSha256
      || this.pmInbox(scope.repository_id)?.repo_key !== scope.repo_key || this.hasLegacyPmRecipient(scope.repository_id)) return null;
    const message = this.linkedPmMail(row);
    return message?.state==='queued'&&message.body!==null?message:null;
  }

  /** A local scan of each repo's first unsettled input, not a second queue. */
  pendingPmInputHeads(now: string = new Date().toISOString()): readonly Pick<PmInputScope, 'repository_id' | 'repo_key'>[] {
    const candidates=this.db.query<Pick<PmInputRow,'seq'|'repository_id'|'repo_key'>,[string]>(`SELECT p.seq,p.repository_id,p.repo_key FROM pm_inputs p
      JOIN (SELECT repository_id,MIN(seq) AS seq FROM pm_inputs WHERE state='queued' OR (state='deferred' AND json_extract(settlement_json,'$.retry_at')<=?)
        GROUP BY repository_id) eligible ON eligible.seq=p.seq ORDER BY p.seq`).all(now);
    const inputHeads=candidates.filter(row=>this.firstUnsettledPmInput(row.repository_id)?.seq===row.seq).map(({repository_id,repo_key})=>({repository_id,repo_key}));
    const mailHeads=this.db.query<Pick<PmInputScope,'repository_id'|'repo_key'>,[]>(`SELECT i.repository_id,i.repo_key FROM pm_inboxes i
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.recipient_kind='pm_inbox' AND m.recipient_repository_id=i.repository_id
        AND m.state='queued' AND m.pm_input_request_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.repository_id=i.repository_id AND a.role='orchestrator' AND a.status='active')
      ORDER BY i.repository_id`).all().filter(row=>this.firstUnsettledPmInput(row.repository_id)===null);
    return inputHeads.concat(mailHeads);
  }

  private pmReceipt(row: PmInputRow, scope: PmInputScope): PmInputReceipt {
    const { seq, repository_id, pm_id, request_id, state, attempt_id, config_revision } = row;
    let blocked_reason: PmInputBlockedReason = null;
    const disposition=state==='unknown'?this.pmUnknownDisposition(row):null;
    if (state === 'unknown' && !disposition) blocked_reason = 'outcome_unknown';
    else if (state === 'deferred') blocked_reason = config_revision !== scope.config_revision ? 'configuration_changed' : 'retry_scheduled';
    else if (state === 'queued') {
      if (config_revision !== scope.config_revision) blocked_reason = 'configuration_changed';
      else {
        const first = this.firstUnsettledPmInput(repository_id);
        if (first && first.seq < seq) {
          if (first.state === 'unknown') blocked_reason = 'earlier_outcome_unknown';
          else if (!samePmIdentity(first, scope)) blocked_reason = 'earlier_identity_changed';
          else if (first.state === 'deferred') blocked_reason = samePmScope(first, scope) ? 'earlier_deferred' : 'earlier_configuration_changed';
          else if (first.state === 'queued' && !samePmScope(first, scope)) blocked_reason = 'earlier_configuration_changed';
        }
      }
    }
    const settlement = row.settlement_json === null ? null : decodePmReceiptSettlement(JSON.parse(row.settlement_json));
    const isRetired = settlement?.state === 'completed' && settlement.reply === null;
    if (isRetired !== (row.retired_settlement_sha256 !== null)
      || (row.retired_typed_quotes_json !== null && (!isRetired || row.payload !== null))) throw new Error('pm_input_settlement_invalid');
    if (state === 'completed' || state === 'unknown' || state === 'deferred' || state === 'cancelled') {
      if (settlement?.state !== state || row.settled_at === null) throw new Error('pm_input_settlement_invalid');
    } else if (settlement !== null || row.settlement_json !== null || row.settled_at !== null) throw new Error('pm_input_settlement_invalid');
    return { seq, repository_id, pm_id, request_id, state, attempt_id, config_revision, blocked_reason, settlement, settled_at: row.settled_at, ...(disposition?{disposition}:{}), stop_requested_at: row.stop_requested_at };
  }

  /** An exact owner stop makes intent durable first. Only verified unsubmitted work can retire immediately. */
  requestPmStop(scope: PmInputScope, target: PmStopTarget, now = new Date().toISOString()): PmInputReceipt | null {
    return this.db.transaction(() => {
      const row = this.pmInput(scope.repository_id, target.target_request_id);
      if (!row || !samePmIdentity(row, scope) || !matchesPmStopTarget(this.pmReceipt(row, scope), target)) return null;
      if (row.stop_requested_at !== null) return this.pmReceipt(row, scope);
      if (row.state === 'running' && row.attempt_id !== null) {
        this.db.query<null, [string, number]>('UPDATE pm_inputs SET stop_requested_at=? WHERE seq=?').run(now, row.seq);
      } else if ((row.state === 'queued' && row.attempt_id === null) || (row.state === 'deferred'
        && row.settlement_json !== null && decodePmInputSettlement(JSON.parse(row.settlement_json))?.state === 'deferred')) {
        this.db.query<null, [string, string, string, number]>("UPDATE pm_inputs SET state='cancelled',stop_requested_at=?,settlement_json=?,settled_at=? WHERE seq=?")
          .run(now, canonicalize(cancelledPmInput()), now, row.seq);
      } else return null;
      return this.pmReceipt(this.pmInput(scope.repository_id, row.request_id)!, scope);
    })();
  }

  /** Internal source dedupe across configuration and checkout changes; no foreign receipt leaves this store. */
  hasPmNote(scope: PmInputScope, note: PmNoteInput): boolean {
    return this.pmInput(scope.repository_id, pmNoteRequestId(scope.repository_id, note)) !== null;
  }

  /** Work observations share the same durable input identity, never a second receipt table. */
  hasPmWork(scope: PmInputScope, work: PmWorkInput): boolean {
    return this.pmInput(scope.repository_id, pmWorkRequestId(scope.repository_id, work)) !== null;
  }

  /** Existing stale-input action uses the same cancellation authority. */
  cancelUnclaimedPmInput(scope: PmInputScope, requestId: string, expectedSeq: number, expectedRevision: string): PmInputReceipt | null {
    const row = this.pmInput(scope.repository_id, requestId);
    if (!row || (row.state !== 'queued' && row.state !== 'deferred' && row.state !== 'cancelled') || row.config_revision === scope.config_revision) return null;
    return this.requestPmStop(scope, { target_request_id: requestId, expected_seq: expectedSeq,
      expected_config_revision: expectedRevision, expected_attempt_id: row.attempt_id });
  }

  /** Only the active exact claim may observe this signal. No request IDs are translated to process addresses. */
  pmStopRequested(claim: PmInputRow): boolean {
    const row = this.pmInput(claim.repository_id, claim.request_id);
    return row !== null && samePmScope(row, claim) && row.seq === claim.seq && row.attempt_id === claim.attempt_id
      && row.attempt_id !== null && row.state === 'running' && row.stop_requested_at !== null;
  }

  acceptPmInput(scope: PmInputScope, requestId: string, payload: string, now: string): PmInputReceipt | null {
    const digest = sha256Prefixed(payload);
    return this.db.transaction(() => {
      const old = this.pmInput(scope.repository_id, requestId);
      if (old) return samePmIdentity(old, scope) && old.payload_sha256 === digest ? this.pmReceipt(old, scope) : null;
      this.db.query<null, [string, string, string, string, string, string, string, string]>(
        "INSERT INTO pm_inputs (repository_id,pm_id,request_id,repo_key,config_revision,payload_sha256,payload,state,created_at) VALUES (?,?,?,?,?,?,?,'queued',?)",
      ).run(scope.repository_id, scope.pm_id, requestId, scope.repo_key, scope.config_revision, digest, payload, now);
      return this.pmReceipt(this.pmInput(scope.repository_id, requestId)!, scope);
    })();
  }

  readPmInput(scope: PmInputScope, requestId: string, expectedPayloadSha256?: string): PmInputReceipt | null {
    const row = this.pmInput(scope.repository_id, requestId);
    return row && samePmIdentity(row, scope) && (expectedPayloadSha256 === undefined || row.payload_sha256 === expectedPayloadSha256)
      ? this.pmReceipt(row, scope) : null;
  }

  /** Recent bounded history and first unresolved separately; a full page cannot conceal blocked work. */
  readPmThread(scope: PmInputScope, beforeSeq: number | null, registrationId?:string): PmThreadView {
    const rows = this.db.query<PmInputRow, [string, string, string, number | null, number]>(
      'SELECT * FROM pm_inputs WHERE repository_id=?1 AND pm_id=?2 AND repo_key=?3 AND (?4 IS NULL OR seq<?4) ORDER BY seq DESC LIMIT ?5',
    ).all(scope.repository_id, scope.pm_id, scope.repo_key, beforeSeq, 101);
    const page = rows.slice(0, 100);
    const mailbox_route=this.readPmMailboxRoute(scope);
    const registered_workers=registrationId!==undefined&&mailbox_route.state==='logical_active'?this.readRegisteredWorkers(scope.repository_id,registrationId):null;
    const entries = page.map(row => {
      let prompt: string | null = null;
      let source: 'typed' | 'note' | 'work' | 'mail' | 'goal' | null = null;
      let quotes: readonly string[] = [];
      let worker_thread_id:string|null=null;
      if (row.retired_typed_quotes_json !== null) {
        source = 'typed';
        quotes = JSON.parse(row.retired_typed_quotes_json);
      } else if (row.payload !== null) {
        try {
          const payload: unknown = JSON.parse(row.payload);
          const goal = decodePmGoalInput(payload);
          const note = decodePmNoteInput(payload);
          const mail = decodePmMailInput(payload);
          const work = decodePmWorkInput(payload);
          if (goal !== null) {
            source = 'goal';
            prompt = `The canonical goal changed (whiteboard #${goal.board_issue}).`;
          } else if (mail !== null) {
            source = 'mail';
            const message = this.linkedPmMail(row);
            prompt = message === null ? null : `Project mailbox message #${message.seq}`;
            if(message?.sender_role==='worker'&&registrationId!==undefined&&registered_workers!==null)
              worker_thread_id=mailboxThreadRef(registrationId,message.sender_thread_id).thread_id;
          } else if (work !== null) {
            source = 'work';
            prompt = `Worker PR #${work.pr}: ${pmWorkLabel(work)}`;
          } else if (note !== null) {
            source = 'note';
            prompt = `Whiteboard note ${note.note_id} condition observed`;
            quotes = [note.note_id];
          } else if (isRecord(payload)) {
            const decoded = decodePmChatMessage(payload);
            source = 'typed';
            prompt = publicPmText(decoded.text);
            quotes = decoded.quotes;
          }
        } catch { /* Do not reconstruct or expose an unreadable payload. */ }
      }
      return { receipt: this.pmReceipt(row, scope), created_at: row.created_at, source, worker_thread_id, prompt, quotes };
    }).reverse();
    const first = this.firstUnsettledPmInput(scope.repository_id);
    const own = first !== null && samePmIdentity(first, scope);
    return {
      repository_id: scope.repository_id, pm_id: scope.pm_id, thread_id: 'main', mailbox_route,
      registered_workers,
      entries, first_unresolved: own ? this.pmReceipt(first, scope) : null,
      blocked_by_other_identity: first !== null && !own,
      next_before_seq: rows.length > 100 ? page[page.length - 1]!.seq : null,
    };
  }

  /** A prior completed typed PM turn retains exact effect evidence after conversation retirement. */
  verifiedPmDispatchClaims(scope:PmInputScope,current:PmInputRow,proofs:readonly {claim_url:string,attempt_id:string}[]):boolean {
    if(current.attempt_id===null||!samePmScope(scope,current)||proofs.length===0||proofs.length>40||this.pmStopRequested(current))return false;
    const exact=this.readPmRunningThread(scope,current.request_id,current.attempt_id,current.payload_sha256);
    if(exact?.first_unresolved?.seq!==current.seq||exact.first_unresolved.attempt_id!==current.attempt_id)return false;
    return this.verifiedPriorPmDispatchClaims(scope,proofs,current.seq);
  }

  /** A source observation can refer to an earlier completed typed dispatch even when the native worker is no longer live. This is not a merge or reclaim authorization. */
  verifiedPriorPmDispatchClaims(scope:PmInputScope,proofs:readonly {claim_url:string,attempt_id:string}[],beforeSeq=Number.MAX_SAFE_INTEGER):boolean {
    if(proofs.length===0||proofs.length>40)return false;
    for(const proof of proofs){
      const rows=this.db.query<PmInputRow,[string,string,string,string]>(
        'SELECT * FROM pm_inputs WHERE repository_id=? AND pm_id=? AND repo_key=? AND attempt_id=? LIMIT 2')
        .all(scope.repository_id,scope.pm_id,scope.repo_key,proof.attempt_id);
      const prior=rows[0];
      if(rows.length!==1||!prior||prior.seq>=beforeSeq||prior.state!=='completed'||prior.settlement_json===null)return false;
      try{
        const typed=prior.retired_typed_quotes_json!==null||(prior.payload!==null&&decodePmChatMessage(JSON.parse(prior.payload))!==null);
        const receipt=decodePmReceiptSettlement(JSON.parse(prior.settlement_json));
        if(!typed||receipt?.state!=='completed'||receipt.effects.kind!=='resolved'||!receipt.effects.references.includes(proof.claim_url))return false;
      }catch{return false;}
    }
    return true;
  }

  /** A read-only fact must still belong to the exact running, unstopped PM attempt. */
  isCurrentPmReadClaim(scope: PmInputScope, claim: PmInputRow): boolean {
    const current = this.pmInput(scope.repository_id, claim.request_id);
    return current !== null && samePmScope(scope, claim) && samePmScope(scope, current)
      && current.seq === claim.seq && current.payload_sha256 === claim.payload_sha256
      && claim.attempt_id !== null && current.attempt_id === claim.attempt_id
      && current.state === 'running' && current.stop_requested_at === null;
  }

  /** Prior conversation for an exact live claim; not another conversation store or queue. */
  readPmRunningThread(scope: PmInputScope, requestId: string, attemptId: string, payloadSha256: string): PmThreadView | null {
    const row = this.pmInput(scope.repository_id, requestId);
    if (!row || !samePmScope(scope, row) || row.state !== 'running' || row.attempt_id !== attemptId
      || row.payload_sha256 !== payloadSha256) return null;
    return this.readPmThread(scope, row.seq);
  }

  claimPmInput(scope: PmInputScope, attemptId: string, now: string = new Date().toISOString()): PmInputRow | null {
    return this.db.transaction(() => {
      const next = this.firstUnsettledPmInput(scope.repository_id) ?? this.intakePmMail(scope, now);
      if (!next || next.payload === null || !samePmScope(next, scope)) return null;
      const prior = next.settlement_json === null ? null : decodePmInputSettlement(JSON.parse(next.settlement_json));
      const ready = next.state === 'queued' || (next.state === 'deferred' && prior?.state === 'deferred' && prior.retry_at <= now);
      if (!ready) return null;
      this.db.query<null, [string, number]>(
        "UPDATE pm_inputs SET state='running',attempt_id=?,settlement_json=NULL,settled_at=NULL WHERE seq=?",
      ).run(attemptId, next.seq);
      return this.pmInput(scope.repository_id, next.request_id);
    })();
  }

  /** Factual native completion + owned cleanup. Only the exact live claim
   * can append it. Never changes input state, effects, or the queue. */
  recordPmNativeCompletion(claim: Readonly<PmInputRow>, now = new Date().toISOString()): boolean {
    const attemptId = claim.attempt_id;
    if (claim.state !== 'running' || attemptId === null || claim.payload === null
      || sha256Prefixed(claim.payload) !== claim.payload_sha256 || !Number.isFinite(Date.parse(now))) return false;
    return this.db.transaction(() => {
      const row = this.pmInput(claim.repository_id, claim.request_id);
      if (!row || row.state !== 'running' || !samePmScope(row, claim) || row.seq !== claim.seq
        || row.attempt_id !== attemptId || row.payload_sha256 !== claim.payload_sha256 || row.payload !== claim.payload) return false;
      this.db.query<null, [number, string, string, string, string, string, string, string, string]>(
        `INSERT INTO pm_native_completions(seq,repository_id,pm_id,repo_key,config_revision,request_id,attempt_id,payload_sha256,observed_at)
         VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(seq) DO NOTHING`,
      ).run(row.seq,row.repository_id,row.pm_id,row.repo_key,row.config_revision,row.request_id,attemptId,row.payload_sha256,now);
      return this.readPmNativeCompletion(claim) !== null;
    })();
  }

  /** Exact stored diagnostic, even after recovery parks the original attempt.
   * A missing observation is not a proof of non-submission or failed cleanup. */
  readPmNativeCompletion(claim: PmNativeCompletionIdentity): PmNativeCompletionFact | null {
    if (claim.attempt_id === null) return null;
    const fact = this.db.query<PmNativeCompletionFact,[number,string,string,string,string,string,string,string]>(
      `SELECT c.* FROM pm_native_completions c JOIN pm_inputs p
        ON p.seq=c.seq AND p.repository_id=c.repository_id AND p.pm_id=c.pm_id AND p.repo_key=c.repo_key
        AND p.config_revision=c.config_revision AND p.request_id=c.request_id AND p.attempt_id=c.attempt_id
        AND p.payload_sha256=c.payload_sha256
        WHERE p.state!='completed' AND c.seq=? AND c.repository_id=? AND c.pm_id=? AND c.repo_key=? AND c.config_revision=?
          AND c.request_id=? AND c.attempt_id=? AND c.payload_sha256=?`,
    ).get(claim.seq,claim.repository_id,claim.pm_id,claim.repo_key,claim.config_revision,claim.request_id,claim.attempt_id,claim.payload_sha256);
    return fact && Number.isFinite(Date.parse(fact.observed_at)) ? fact : null;
  }

  /** Atomically records an exact attempt's receipt and preserves the accepted input for retention. */
  settlePmInput(scope: PmInputScope, requestId: string, attemptId: string, result: PmInputSettlement, now = new Date().toISOString()): boolean {
    const settlement = decodePmInputSettlement(result);
    if (settlement === null) return false;
    return this.db.transaction(() => {
      const row = this.pmInput(scope.repository_id, requestId);
      if (!row || !samePmScope(scope, row) || row.attempt_id !== attemptId) return false;
      // A verified no-submission settlement cannot schedule a retry after an owner stop.
      const effective = row.stop_requested_at !== null && settlement.state === 'deferred' ? cancelledPmInput() : settlement;
      if (effective.state === 'cancelled' && row.stop_requested_at === null) return false;
      const serialized = canonicalize(effective);
      // Retrying the identical receipt is harmless, but cannot change an unknown or terminal outcome.
      if (row.state === 'completed' || row.state === 'unknown' || row.state === 'deferred' || row.state === 'cancelled') return row.state === effective.state && (row.retired_settlement_sha256 === null
        ? row.settlement_json === serialized : row.retired_settlement_sha256 === sha256Prefixed(serialized));
      if (row.state !== 'running') return false;
      const receiptStates=this.db.query<{state:PmApprovalReceipt['state']},[string,string,string]>("SELECT state FROM pm_native_approvals WHERE repository_id=? AND input_request_id=? AND attempt_id=?")
        .all(row.repository_id,row.request_id,attemptId);
      // A live native ask proves this attempt reached an actual request; it cannot be relabeled unsubmitted and replayed.
      if ((effective.state==='deferred'||effective.state==='cancelled')&&receiptStates.length>0) return false;
      if (effective.state==='completed'&&receiptStates.some(item=>item.state==='pending'||item.state==='deciding'||item.state==='unknown')) return false;
      this.db.query<null,[string,string,string]>("UPDATE pm_native_approvals SET state=CASE WHEN state='pending' THEN 'expired' ELSE 'unknown' END WHERE repository_id=? AND input_request_id=? AND attempt_id=? AND state IN ('pending','deciding')")
        .run(row.repository_id,row.request_id,attemptId);
      const link = this.db.query<{ message_id: string }, [string, string]>("SELECT message_id FROM messages WHERE recipient_kind='pm_inbox' AND recipient_repository_id=? AND pm_input_request_id=?").get(row.repository_id, row.request_id);
      if (effective.state === 'completed') {
        let isMail = false;
        try { const payload: unknown = JSON.parse(row.payload ?? 'null'); isMail = isRecord(payload) && payload.source === 'mail'; } catch { /* Original typed legacy test input. */ }
        if (isMail !== (link !== null)) return false;
      }
      if (effective.state === 'completed' && effective.distillation.kind === 'pending') {
        // Do not advance an unverifiable source merely because its settlement has valid shape.
        if (row.payload === null || sha256Prefixed(row.payload) !== row.payload_sha256) return false;
        if (link !== null) {
          const message = this.linkedPmMail(row);
          if (!message || message.body === null || message.question_id !== null || message.state !== 'queued'
            || !['report','review_result'].includes(message.purpose)) return false;
        } else {
          try {
            const payload:unknown = JSON.parse(row.payload);
            if (!isRecord(payload) || decodePmGoalInput(payload) || decodePmNoteInput(payload) || decodePmWorkInput(payload)
              || decodePmMailInput(payload) || canonicalize(decodePmChatMessage(payload)) !== row.payload) return false;
          } catch { return false; }
        }
      }
      if (effective.state === 'completed' && link !== null) {
        const message = this.linkedPmMail(row);
        if (!message || message.message_id !== link.message_id || message.state !== 'queued') return false;
        this.db.query<null, [string]>("UPDATE messages SET state='processed' WHERE recipient_kind='pm_inbox' AND message_id=?").run(message.message_id);
      }
      if(effective.state==='completed'&&effective.distillation.kind!=='pending'&&link===null
        &&row.payload===canonicalize({text:LEGACY_PM_RECOVERY_PROMPT,quotes:[]})
        &&sha256Prefixed(row.payload)===row.payload_sha256){
        this.db.query<null,[string,string]>('UPDATE pm_inboxes SET legacy_recovery_pending=0 WHERE repository_id=? AND repo_key=? AND legacy_recovery_pending=1')
          .run(scope.repository_id,scope.repo_key);
      }
      const update = this.db.query<null, [string, string, string, number]>(
        "UPDATE pm_inputs SET state=?,settlement_json=?,settled_at=? WHERE seq=?",
      ).run(effective.state, serialized, now, row.seq);
      // The decoded completed settlement already proves native cleanup. Keep
      // the transitional milestone only where the attempt is still uncertain.
      // Scope the retirement to the exact same bound input and attempt.
      if(update.changes===1 && effective.state==='completed' && effective.cleanup==='confirmed'){
        try {
          this.db.query<null,[number,string,string,string,string,string,string,string]>(
            `DELETE FROM pm_native_completions WHERE seq=? AND repository_id=? AND pm_id=? AND repo_key=?
              AND config_revision=? AND request_id=? AND attempt_id=? AND payload_sha256=?`,
          ).run(row.seq,row.repository_id,row.pm_id,row.repo_key,row.config_revision,row.request_id,attemptId,row.payload_sha256);
        } catch {
          // Diagnostic retirement must not gate an otherwise valid settlement.
          // A database-level transaction/commit failure still fails as before.
          process.stderr.write('supervisor_pm_native_completion_retirement_unavailable\n');
        }
      }
      return true;
    })();
  }

  /** Supervisor-owned retention. Only exact old, verified completion loses conversational text. */
  retirePmConversation(now = new Date().toISOString()): number {
    const cutoff = new Date(Date.parse(now) - 90 * 24 * 60 * 60 * 1000).toISOString();
    return this.db.transaction(() => {
      const rows = this.db.query<PmInputRow, [string, string]>(`SELECT p.* FROM pm_inputs p
        WHERE p.state='completed' AND p.retired_settlement_sha256 IS NULL AND p.payload IS NOT NULL
        AND p.created_at<? AND p.settled_at<?
        AND NOT EXISTS (SELECT 1 FROM pm_native_approvals a WHERE a.repository_id=p.repository_id AND a.input_request_id=p.request_id AND a.state!='answered')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.recipient_kind='pm_inbox' AND m.recipient_repository_id=p.repository_id AND m.pm_input_request_id=p.request_id AND m.state!='processed')`).all(cutoff, cutoff);
      let retired = 0;
      for (const row of rows) {
        if (row.attempt_id === null || row.settlement_json === null || row.settled_at === null
          || row.payload === null || sha256Prefixed(row.payload) !== row.payload_sha256
          || !Number.isFinite(Date.parse(row.created_at)) || !Number.isFinite(Date.parse(row.settled_at))
          || Date.parse(row.created_at) >= Date.parse(cutoff) || Date.parse(row.settled_at) >= Date.parse(cutoff)) continue;
        let settlement: PmInputSettlement | null;
        let payload: unknown;
        try {
          settlement = decodePmInputSettlement(JSON.parse(row.settlement_json));
          payload = JSON.parse(row.payload);
        } catch { continue; }
        if (settlement?.state !== 'completed' || settlement.distillation.kind === 'pending' || canonicalize(settlement) !== row.settlement_json) continue;
        const mail = decodePmMailInput(payload);
        const linked = this.db.query<{ message_id: string; state: string }, [string, string]>(
          "SELECT message_id,state FROM messages WHERE recipient_kind='pm_inbox' AND recipient_repository_id=? AND pm_input_request_id=?"
        ).get(row.repository_id, row.request_id);
        if (mail !== null ? linked?.state !== 'processed' || this.linkedPmMail(row) === null : linked !== null) continue;
        let typedQuotes: string | null = null;
        if (!mail && !decodePmGoalInput(payload) && !decodePmNoteInput(payload) && !decodePmWorkInput(payload)) {
          if (!isRecord(payload)) continue;
          try { typedQuotes = canonicalize(decodePmChatMessage(payload).quotes); } catch { continue; }
        }
        const approvals = this.db.query<PmApprovalRow,[string,string]>(
          'SELECT * FROM pm_native_approvals WHERE repository_id=? AND input_request_id=?'
        ).all(row.repository_id,row.request_id);
        // Resolved native approvals have their own immutable receipt. Only the duplicate typed chat may expire.
        if (approvals.length > 0) {
          if (typedQuotes === null) continue;
          try {
            if (!approvals.every(approval => {
              const receipt = pmApprovalReceipt(approval);
              return samePmScope(approval,row) && approval.attempt_id === row.attempt_id
                && receipt.state === 'answered' && receipt.decided_at !== null
                && Date.parse(receipt.created_at) >= Date.parse(row.created_at)
                && Date.parse(receipt.decided_at) >= Date.parse(receipt.created_at)
                && Date.parse(receipt.decided_at) <= Date.parse(row.settled_at!);
            })) continue;
          } catch { continue; }
        }
        const {brain_fallback: _operationalFallback, ...retained} = settlement;
        const changes = this.db.query<null, [string | null, string | null, string, string, number]>(`UPDATE pm_inputs SET payload=?,retired_typed_quotes_json=?,
          settlement_json=?,retired_settlement_sha256=? WHERE seq=? AND retired_settlement_sha256 IS NULL`)
          .run(typedQuotes === null ? row.payload : null, typedQuotes, canonicalize({ ...retained, reply: null, retired_at: now }),
            sha256Prefixed(row.settlement_json), row.seq).changes;
        retired += changes;
      }
      this.retireOrdinaryMailBodies(cutoff,now);
      return retired;
    })();
  }

  /** One existing retention transaction. Only ordinary mail with verified completed evidence retires its body. */
  private retireOrdinaryMailBodies(cutoff:string,now:string):void {
    const rows=this.db.query<PmInputRow,[string,string,string]>(`SELECT p.* FROM pm_inputs p JOIN messages m
      ON m.recipient_repository_id=p.repository_id AND m.pm_input_request_id=p.request_id
      WHERE p.state='completed' AND p.retired_settlement_sha256 IS NOT NULL AND p.payload IS NOT NULL
      AND p.created_at<? AND p.settled_at<? AND m.created_at<?
      AND m.recipient_kind='pm_inbox' AND m.pm_question_id IS NULL AND m.purpose IN ('report','review_result') AND m.state='processed' AND m.body IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pm_native_approvals a WHERE a.repository_id=p.repository_id AND a.input_request_id=p.request_id)
      AND NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.assignment_id=m.sender_assignment_id)
      AND NOT EXISTS (SELECT 1 FROM wakes w WHERE w.message_id=m.message_id AND w.state!='closed')`).all(cutoff,cutoff,cutoff);
    const before=Date.parse(cutoff);
    for(const row of rows){
      if(row.attempt_id===null||row.settled_at===null||row.settlement_json===null||row.retired_settlement_sha256===null
        ||!/^sha256:[0-9a-f]{64}$/u.test(row.retired_settlement_sha256))continue;
      try{
        const receipt=decodePmReceiptSettlement(JSON.parse(row.settlement_json));
        if(receipt?.state!=='completed'||receipt.reply!==null||receipt.distillation.kind!=='verified'||canonicalize(receipt)!==row.settlement_json)continue;
        const mail=this.linkedPmMail(row);
        if(!mail||mail.body===null||mail.question_id!==null||mail.state!=='processed')continue;
        const times=[mail.created_at,row.created_at,row.settled_at].map(value=>Date.parse(value));
        if(times.some(value=>!Number.isFinite(value)||value>=before)||times[0]!>times[1]!||times[1]!>times[2]!)continue;
        const binding=pmMailInput({...mail,body:mail.body}).binding_sha256;
        this.db.query<null,[string,string,string,number]>(`UPDATE messages SET body=NULL,body_retired_at=?,retired_binding_sha256=?,
          retired_metadata_sha256=? WHERE seq=? AND recipient_kind='pm_inbox' AND pm_question_id IS NULL AND purpose IN ('report','review_result') AND state='processed' AND body IS NOT NULL`)
          .run(now,binding,sha256Prefixed(canonicalize(pmSourceMetadata(mail))),mail.seq);
      }catch{/* An unverified source receipt retains its original body. */}
    }
  }

  /** Count every outstanding lease, including those of replaced assignments. */
  readBbsCounts(repositoryId: string): BbsCountsV1 | null {
    return this.db.query<BbsCountsV1, [string]>(
      `SELECT (SELECT COUNT(*) FROM messages WHERE recipient_repository_id = ?1 AND state = 'queued') AS unread,
              (SELECT COUNT(*) FROM assignments WHERE repository_id = ?1 AND status = 'active') AS active_assignments,
              (SELECT COUNT(*) FROM execution_slots WHERE repository_id = ?1) AS held_slots`,
    ).get(repositoryId);
  }

  /** In-place session changes keep the assignment. An ACK ends redelivery but does not confirm handling. */
  hasUnprocessedMail(assignmentId: string): boolean {
    return this.db.query<{ pending: number }, [string]>(
      `SELECT 1 AS pending FROM messages
       WHERE recipient_kind='seat' AND recipient_assignment_id = ? AND state IN ('queued', 'acknowledged') LIMIT 1`,
    ).get(assignmentId) !== null;
  }

  isRelaunchReserved(assignmentId: string): boolean {
    const state = this.findAction(relaunchActionId(assignmentId))?.state;
    return state === 'running' || state === 'outcome_unknown';
  }

  /** The caller types the exit command in the same synchronous step. Only the service writes, so no mail can land in between. */
  reserveRelaunch(assignmentId: string): MailboxRelaunchReservation {
    if (this.findActiveSeatByAssignmentId(assignmentId) === null) return { status: 'refused', reason: 'mail_assignment_not_current' };
    if (this.hasUnprocessedMail(assignmentId)) return { status: 'refused', reason: 'mail_queued' };
    const earlier = this.isRelaunchReserved(assignmentId);
    if (!earlier && !this.advanceRelaunch(assignmentId, ['start'])) return { status: 'refused', reason: 'mail_state_transition_refused' };
    // A redispatch can register the successor while the exit command waits. No event moves that completed relaunch.
    const unconfirmed = () => this.advanceRelaunch(assignmentId, ['unconfirmed']);
    return {
      status: 'reserved',
      unconfirmed: () => { unconfirmed(); },
      // Only a relaunch that still runs can be proven not run here. An outcome that is already unknown can belong to another attempt.
      cancel: () => { if (!earlier && unconfirmed()) this.advanceRelaunch(assignmentId, ['verified_not_run']); },
    };
  }

  /** Applies each event that the current state accepts, and reports whether the state changed. */
  private advanceRelaunch(assignmentId: string, events: readonly MailboxActionEvent[]): boolean {
    const actionId = relaunchActionId(assignmentId);
    const current = this.findAction(actionId)?.state ?? 'pending';
    const next = events.reduce<MailboxActionState>((state, event) => nextMailboxActionState(state, event) ?? state, current);
    if (next !== current) this.setActionState(actionId, next);
    return next !== current;
  }

  registerAssignment(input: RegisterAssignmentInput, bindingKeyDigest: string): MailboxAssignment {
    if (input.role === 'orchestrator' && this.pmInbox(input.repository_id) !== null) throw new Error('mail_pm_route_conflict');
    const run = this.db.transaction(() => {
      const replaced = this.db.query<AssignmentRow, [string, string, string]>(
        `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
         FROM assignments
         WHERE repository_id = ? AND thread_id = ? AND role = ? AND status = 'active'`,
      ).all(input.repository_id, input.thread_id, input.role);
      for (const old of replaced) {
        this.db.query<null, [string]>(
          `UPDATE assignments SET status = 'replaced', binding_key_digest = NULL WHERE assignment_id = ?`,
        ).run(old.assignment_id);
        this.advanceRelaunch(old.assignment_id, ['completed', 'verified_completed']);
        const oldMessages = this.db.query<{ message_id: string; state: MailboxMessageState }, [string]>(
          `SELECT message_id, state FROM messages WHERE recipient_kind='seat' AND recipient_assignment_id = ?`,
        ).all(old.assignment_id);
        for (const message of oldMessages) {
          if (message.state !== 'queued') continue;
          this.db.query<null, [string]>(
            `UPDATE messages SET state = 'superseded' WHERE recipient_kind='seat' AND message_id = ?`,
          ).run(message.message_id);
        }
      }
      this.db.query<null, [string, string, string, string, string, string, string | null, string | null, string | null, string]>(
        `INSERT INTO assignments
           (assignment_id, repository_id, thread_id, role, session_id, status, binding_key_digest, host, native_session_id, hc_address, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      ).run(
        input.assignment_id,
        input.repository_id,
        input.thread_id,
        input.role,
        input.session_id,
        bindingKeyDigest,
        input.host,
        input.native_session_id,
        input.hc_address,
        input.created_at,
      );
    });
    run();
    return {
      repository_id: input.repository_id,
      thread_id: input.thread_id,
      role: input.role,
      assignment_id: input.assignment_id,
      session_id: input.session_id,
    };
  }

  findActiveAssignment(repositoryId: string, threadId: string, role: MailboxSeatRole): MailboxSeatBinding | null {
    return this.findActiveAssignmentTarget(repositoryId, threadId, role)?.seat ?? null;
  }

  findActiveAssignmentTarget(repositoryId: string, threadId: string, role: MailboxSeatRole): MailboxAssignmentTarget | null {
    const row = this.db.query<AssignmentRow, [string, string, string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE repository_id = ? AND thread_id = ? AND role = ? AND status = 'active'
       LIMIT 1`,
    ).get(repositoryId, threadId, role);
    return row ? targetFromRow(row) : null;
  }

  /** Every current assignment at one pane address. No index makes the address unique, so the caller decides on several rows. */
  listActiveTargetsAtAddress(hcAddress: string): readonly MailboxAssignmentTarget[] {
    const rows = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE hc_address = ? AND status = 'active'`,
    ).all(hcAddress);
    return rows.map(targetFromRow);
  }

  /** Commit canonical facts while the same logical worker and previous completed typed dispatch are current. */
  acceptPmCanonicalWork(scope:PmInputScope,observations:readonly PmCanonicalWorkObservation[]):boolean {
    if(this.readPmMailboxRoute(scope).state!=='logical_active')return false;
    const currentWorkers=this.listPmSourceWorkers(scope.repository_id);
    let admitted=false;
    for(const {worker,work,proofs} of observations){
      if(worker.repository_id!==scope.repository_id||worker.role!=='worker'||!new RegExp(`^issue:${work.issue}(?::|$)`,'u').test(worker.thread_id))continue;
      const current=currentWorkers.filter(binding=>new RegExp(`^issue:${work.issue}(?::|$)`,'u').test(binding.thread_id));
      if(current.length!==1||!current[0]||!sameMailboxSeatBinding(current[0],worker)||!this.verifiedPriorPmDispatchClaims(scope,proofs)||this.hasPmWork(scope,work))continue;
      admitted=this.acceptPmInput(scope,pmWorkRequestId(scope.repository_id,work),canonicalize(work),new Date().toISOString())!==null||admitted;
    }
    return admitted;
  }

  /** Scope verified by the PM route. Only registered logical bindings, never a process/history proof. */
  private readRegisteredWorkers(repositoryId:string,registrationId:string):PmRegisteredWorkerDirectory {
    const rows=this.db.query<{thread_id:string},[string]>(
      "SELECT thread_id FROM assignments WHERE repository_id=? AND role='worker' AND status='active' ORDER BY thread_id LIMIT 101"
    ).all(repositoryId);
    return {threads:rows.slice(0,100).map(row=>{
      return mailboxThreadRef(registrationId,row.thread_id);
    }),truncated:rows.length>100};
  }

  /** Durable current logical worker bindings, not evidence of a running native process. */
  listPmSourceWorkers(repositoryId:string):readonly MailboxSeatBinding[] {
    return this.db.query<AssignmentRow,[string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments WHERE repository_id=? AND role='worker' AND status='active'`,
    ).all(repositoryId).map(row=>targetFromRow(row).seat);
  }

  /** Current worker execution bindings; no credential or message body leaves this port. */
  listPmWorkerBindings(repositoryId: string): readonly MailboxAssignmentTarget[] {
    return this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments WHERE repository_id = ? AND role = 'worker' AND status = 'active' AND hc_address IS NOT NULL`,
    ).all(repositoryId).map(targetFromRow).filter(target => !target.seat.session_id.startsWith('launch:'));
  }

  listWorkerThreads(repositoryId: string): readonly MailboxWorkerThread[] {
    return this.db.query<MailboxWorkerThread, [string]>(
      `SELECT hc_address, thread_id FROM assignments
       WHERE repository_id = ? AND role = 'worker' AND status = 'active' AND hc_address IS NOT NULL
       ORDER BY hc_address, thread_id`,
    ).all(repositoryId);
  }

  findSeatByAssignmentId(assignmentId: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE assignment_id = ?
       LIMIT 1`,
    ).get(assignmentId);
    return row ? seatFromAssignment(row) : null;
  }

  findActiveSeatByBindingDigest(digest: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE binding_key_digest = ? AND status = 'active'
       LIMIT 1`,
    ).get(digest);
    return row ? seatFromAssignment(row) : null;
  }

  findActiveSeatByAssignmentId(assignmentId: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE assignment_id = ? AND status = 'active'
       LIMIT 1`,
    ).get(assignmentId);
    return row ? seatFromAssignment(row) : null;
  }

  findActiveTarget(assignmentId: string, sessionId: string): MailboxAssignmentTarget | null {
    const row = this.db.query<AssignmentRow, [string, string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments
       WHERE assignment_id = ? AND session_id = ? AND status = 'active'
       LIMIT 1`,
    ).get(assignmentId, sessionId);
    return row ? targetFromRow(row) : null;
  }

  findTargetByAssignmentId(assignmentId: string): MailboxAssignmentTarget | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments WHERE assignment_id = ? LIMIT 1`,
    ).get(assignmentId);
    return row ? targetFromRow(row) : null;
  }

  listQueuedSeats(): readonly MailboxQueuedSeat[] {
    const rows = this.db.query<AssignmentRow & { readonly message_id: string; readonly max_seq: number }, []>(
      `SELECT a.assignment_id, a.repository_id, a.thread_id, a.role, a.session_id, a.status,
              a.host, a.native_session_id, a.hc_address,
              (SELECT m2.message_id FROM messages m2
                WHERE m2.recipient_kind='seat' AND m2.recipient_assignment_id = a.assignment_id AND m2.state = 'queued'
                ORDER BY m2.seq ASC LIMIT 1) AS message_id,
              MAX(m.seq) AS max_seq
       FROM messages m
       JOIN assignments a ON a.assignment_id = m.recipient_assignment_id AND a.status = 'active'
       WHERE m.recipient_kind='seat' AND m.state = 'queued'
       GROUP BY a.assignment_id, a.repository_id, a.thread_id, a.role, a.session_id, a.status,
                a.host, a.native_session_id, a.hc_address
       ORDER BY MIN(m.seq) ASC`,
    ).all();
    return rows.map(row => ({ ...targetFromRow(row), message_id: row.message_id, max_seq: row.max_seq }));
  }

  /** The wake represents mail that is still queued; an ACK stops any new wake delivery for it. */
  wakeIsQueued(wake: MailboxWakeRecord): boolean {
    const message = this.findMessage(wake.message_id);
    return message !== null && message.state === 'queued';
  }

  queuedSeatBatch(assignmentId: string): MailboxQueuedBatch | null {
    const row = this.db.query<{ readonly message_id: string | null; readonly max_seq: number | null }, [string, string]>(
      `SELECT (SELECT message_id FROM messages
                WHERE recipient_kind='seat' AND recipient_assignment_id = ? AND state = 'queued'
                ORDER BY seq ASC LIMIT 1) AS message_id,
              MAX(seq) AS max_seq
       FROM messages WHERE recipient_kind='seat' AND recipient_assignment_id = ? AND state = 'queued'`,
    ).get(assignmentId, assignmentId);
    if (row === null || row.message_id === null || row.max_seq === null) return null;
    return { message_id: row.message_id, max_seq: row.max_seq };
  }

  lastSubmittedWakeSeq(assignmentId: string): number | null {
    const row = this.db.query<{ readonly seq: number | null }, [string]>(
      `SELECT MAX(seq) AS seq FROM wakes
       WHERE assignment_id = ? AND (state = 'sent' OR (state = 'closed' AND submission = 'submitted'))`,
    ).get(assignmentId);
    return row?.seq ?? null;
  }

  bindSession(assignmentId: string, sessionId: string, target: BindSessionTarget = {}): MailboxSeatBinding {
    const current = this.findActiveSeatByAssignmentId(assignmentId);
    if (current === null) return this.findSeatByAssignmentId(assignmentId)!;
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments WHERE assignment_id = ? LIMIT 1`,
    ).get(assignmentId)!;
    this.db.query<null, [string, string, string | null, string | null, string]>(
      `UPDATE assignments
       SET session_id = ?, native_session_id = ?, host = ?, hc_address = ?
       WHERE assignment_id = ? AND status = 'active'`,
    ).run(
      sessionId,
      sessionId,
      target.host === undefined ? row.host : target.host,
      target.hc_address === undefined ? row.hc_address : target.hc_address,
      assignmentId,
    );
    return this.findActiveSeatByAssignmentId(assignmentId)!;
  }

  updateBindingTarget(assignmentId: string, target: BindSessionTarget): MailboxSeatBinding {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status, host, native_session_id, hc_address
       FROM assignments WHERE assignment_id = ? AND status = 'active' LIMIT 1`,
    ).get(assignmentId);
    if (row === null) return this.findSeatByAssignmentId(assignmentId)!;
    this.db.query<null, [string | null, string | null, string]>(
      `UPDATE assignments
       SET host = ?, hc_address = ?
       WHERE assignment_id = ? AND status = 'active'`,
    ).run(
      target.host === undefined ? row.host : target.host,
      target.hc_address === undefined ? row.hc_address : target.hc_address,
      assignmentId,
    );
    return this.findActiveSeatByAssignmentId(assignmentId)!;
  }

  insertMessage(input: InsertMessageInput): MailboxMessageRecord {
    this.db.query<null, [string, string, string, string, string, string, string, string, string, string, string]>(
      `INSERT INTO messages
         (message_id, sender_assignment_id, sender_session_id, recipient_kind,
          recipient_repository_id, recipient_thread_id, recipient_role,
          recipient_assignment_id, recipient_session_id, purpose, body, state, created_at)
       VALUES (?, ?, ?, 'seat', ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
    ).run(
      input.message_id,
      input.sender_assignment_id,
      input.sender_session_id,
      input.recipient.repository_id,
      input.recipient.thread_id,
      input.recipient.role,
      input.recipient.assignment_id,
      input.recipient.session_id,
      input.purpose,
      input.body,
      input.created_at,
    );
    return this.findMessage(input.message_id)!;
  }

  findMessage(messageId: string): MailboxMessageRecord | null {
    const row = this.db.query<MessageRow, [string]>(
      `SELECT seq, message_id, sender_assignment_id, sender_session_id,
              recipient_repository_id, recipient_thread_id, recipient_role,
              recipient_assignment_id, recipient_session_id, purpose, body, state, created_at
       FROM messages WHERE recipient_kind='seat' AND message_id = ?`,
    ).get(messageId);
    return row ? messageFromRow(row) : null;
  }

  setMessageState(messageId: string, state: MailboxMessageState): MailboxMessageRecord {
    this.db.query<null, [string, string]>(
      `UPDATE messages SET state = ? WHERE recipient_kind='seat' AND message_id = ?`,
    ).run(state, messageId);
    return this.findMessage(messageId)!;
  }

  findRecipientMessage(messageId: string): MailboxReadMessageRecord | null {
    const row = this.db.query<ReadMessageRow, [string]>(`${READ_MESSAGE} WHERE m.recipient_kind='seat' AND m.message_id = ?`).get(messageId);
    return row ? readMessageFromRow(row) : null;
  }

  listMessages(assignmentId: string, cursor: number, state: MailboxMessageState | null): readonly MailboxReadMessageRecord[] {
    const select = `${READ_MESSAGE} WHERE m.recipient_kind='seat' AND m.recipient_assignment_id = ? AND m.seq > ?`;
    const rows = state === null
      ? this.db.query<ReadMessageRow, [string, number]>(`${select} ORDER BY m.seq ASC`).all(assignmentId, cursor)
      : this.db.query<ReadMessageRow, [string, number, MailboxMessageState]>(`${select} AND m.state = ? ORDER BY m.seq ASC`).all(assignmentId, cursor, state);
    return rows.map(readMessageFromRow);
  }

  listInboxMessages(assignmentId: string, cursor: number, limit: number): MailboxInboxPage {
    const rows = this.db.query<InboxMessageRow, [string, number, number]>(
      `SELECT ${RECIPIENT_FIELDS} ${WITH_SENDER}
       WHERE m.recipient_kind='seat' AND m.recipient_assignment_id = ? AND m.seq > ? AND m.state = 'queued'
       ORDER BY m.seq ASC LIMIT ?`,
    ).all(assignmentId, cursor, limit + 1);
    const hasMore = rows.length > limit;
    const delivered = rows.slice(0, limit);
    const last = delivered[delivered.length - 1];
    return {
      messages: delivered.map(inboxMessageFromRow),
      cursor: last === undefined ? cursor : last.seq,
      has_more: hasMore,
    };
  }

  /**
   * The newest reports of workers to this session. Mail that came before the first bind of the assignment names its
   * launch placeholder. Supervisor notices have the same purpose, but no sender assignment. A superseded report is void.
   */
  listWorkerReports(recipient: MailboxSeatBinding, limit: number): readonly MailboxWorkerReport[] {
    return this.db.query<MailboxWorkerReport, [string, string, number]>(
      `SELECT m.message_id, s.thread_id, m.created_at
       FROM messages m JOIN assignments s ON s.assignment_id = m.sender_assignment_id
       WHERE m.recipient_kind='seat' AND m.recipient_assignment_id = ? AND (m.recipient_session_id = ? OR m.recipient_session_id LIKE 'launch:%')
         AND m.purpose = 'report' AND s.role = 'worker' AND m.state != 'superseded'
       ORDER BY m.seq DESC LIMIT ?`,
    ).all(recipient.assignment_id, recipient.session_id, limit);
  }

  insertWake(wake: MailboxWakeRecord): MailboxWakeRecord {
    this.db.query<null, [string, string, number, string, string, string, string, string, MailboxWakeRecordState, MailboxWakeMode, MailboxWakeReason | null, MailboxWakeSubmission, number, number | null, number | null, string]>(
      `INSERT INTO wakes
         (wake_id, message_id, seq, repository_id, thread_id, role, assignment_id, session_id, state,
          mode, reason, submission, attempts, retry_at, turn_base, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      wake.wake_id,
      wake.message_id,
      wake.seq,
      wake.seat.repository_id,
      wake.seat.thread_id,
      wake.seat.role,
      wake.seat.assignment_id,
      wake.seat.session_id,
      wake.state,
      wake.mode,
      wake.reason,
      wake.submission,
      wake.attempts,
      wake.retry_at,
      wake.turn_base,
      wake.created_at,
    );
    return this.findWake(wake.wake_id)!;
  }

  findWake(wakeId: string): MailboxWakeRecord | null {
    const row = this.db.query<WakeRow, [string]>(
      `SELECT wake_id, message_id, seq, repository_id, thread_id, role, assignment_id, session_id, state,
              mode, reason, submission, attempts, retry_at, turn_base, created_at
       FROM wakes WHERE wake_id = ?`,
    ).get(wakeId);
    return row ? wakeFromRow(row) : null;
  }

  setWakeState(wakeId: string, state: MailboxWakeRecordState): MailboxWakeRecord {
    this.db.query<null, [string, string]>(
      `UPDATE wakes SET state = ? WHERE wake_id = ?`,
    ).run(state, wakeId);
    return this.findWake(wakeId)!;
  }

  setWakeBatch(wakeId: string, messageId: string, seq: number): MailboxWakeRecord {
    this.db.query<null, [string, number, string]>(
      `UPDATE wakes SET message_id = ?, seq = ? WHERE wake_id = ?`,
    ).run(messageId, seq, wakeId);
    return this.findWake(wakeId)!;
  }

  setWakeMode(wakeId: string, mode: MailboxWakeMode, reason: MailboxWakeReason | null): MailboxWakeRecord {
    this.db.query<null, [string, string | null, string]>(
      `UPDATE wakes SET mode = ?, reason = ? WHERE wake_id = ?`,
    ).run(mode, reason, wakeId);
    return this.findWake(wakeId)!;
  }

  setWakeSubmission(wakeId: string, submission: MailboxWakeSubmission): MailboxWakeRecord {
    this.db.query<null, [string, string]>(
      `UPDATE wakes SET submission = ? WHERE wake_id = ?`,
    ).run(submission, wakeId);
    return this.findWake(wakeId)!;
  }

  setWakeRetry(wakeId: string, attempts: number, retryAt: number | null): MailboxWakeRecord {
    this.db.query<null, [number, number | null, string]>(
      `UPDATE wakes SET attempts = ?, retry_at = ? WHERE wake_id = ?`,
    ).run(attempts, retryAt, wakeId);
    return this.findWake(wakeId)!;
  }

  setWakeTurnBase(wakeId: string, turnBase: number | null): MailboxWakeRecord {
    this.db.query<null, [number | null, string]>(
      `UPDATE wakes SET turn_base = ? WHERE wake_id = ?`,
    ).run(turnBase, wakeId);
    return this.findWake(wakeId)!;
  }

  listWakes(): readonly MailboxWakeRecord[] {
    const rows = this.db.query<WakeRow, []>(
      `SELECT wake_id, message_id, seq, repository_id, thread_id, role, assignment_id, session_id, state,
              mode, reason, submission, attempts, retry_at, turn_base, created_at
       FROM wakes ORDER BY wake_id`,
    ).all();
    return rows.map(wakeFromRow);
  }

  findAction(actionId: string): MailboxActionRecord | null {
    const row = this.db.query<ActionRow, [string]>(
      `SELECT action_id, state FROM business_actions WHERE action_id = ?`,
    ).get(actionId);
    return row ? { action_id: row.action_id, state: row.state } : null;
  }

  setActionState(actionId: string, state: MailboxActionState): MailboxActionRecord {
    this.db.query<null, [string, string]>(
      `INSERT INTO business_actions (action_id, state) VALUES (?, ?)
       ON CONFLICT(action_id) DO UPDATE SET state = excluded.state`,
    ).run(actionId, state);
    return { action_id: actionId, state };
  }

  listActions(): readonly MailboxActionRecord[] {
    const rows = this.db.query<ActionRow, []>(
      `SELECT action_id, state FROM business_actions ORDER BY action_id`,
    ).all();
    return rows.map(row => ({ action_id: row.action_id, state: row.state }));
  }

  findSlot(assignmentId: string, sessionId: string): MailboxExecutionSlot | null {
    const row = this.db.query<SlotRow, [string, string]>(
      `SELECT repository_id, thread_id, role, assignment_id, session_id, wake_id
       FROM execution_slots WHERE assignment_id = ? AND session_id = ?`,
    ).get(assignmentId, sessionId);
    return row ? slotFromRow(row) : null;
  }

  findSlotByWake(wakeId: string): MailboxExecutionSlot | null {
    const row = this.db.query<SlotRow, [string]>(
      `SELECT repository_id, thread_id, role, assignment_id, session_id, wake_id
       FROM execution_slots WHERE wake_id = ? LIMIT 1`,
    ).get(wakeId);
    return row ? slotFromRow(row) : null;
  }

  listSlots(): readonly MailboxExecutionSlot[] {
    const rows = this.db.query<SlotRow, []>(
      `SELECT repository_id, thread_id, role, assignment_id, session_id, wake_id
       FROM execution_slots ORDER BY assignment_id, session_id`,
    ).all();
    return rows.map(slotFromRow);
  }

  writeSlot(slot: MailboxExecutionSlot): void {
    this.db.query<null, [string, string, string, string, string, string]>(
      `INSERT INTO execution_slots (repository_id, thread_id, role, assignment_id, session_id, wake_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      slot.repository_id,
      slot.thread_id,
      slot.role,
      slot.assignment_id,
      slot.session_id,
      slot.wake_id,
    );
  }

  deleteSlot(assignmentId: string, sessionId: string): void {
    this.db.query<null, [string, string]>(
      `DELETE FROM execution_slots WHERE assignment_id = ? AND session_id = ?`,
    ).run(assignmentId, sessionId);
  }

  setDispatcherError(code: string, at: string): void {
    this.dispatcherError = { code, at };
  }

  lastDispatcherError(): MailboxDispatcherErrorRecord | null {
    return this.dispatcherError;
  }

  listWorkerDeliveryMessages(repositoryId:string,threadId:string,prefix:string): readonly MailboxMessageRecord[] {
    return this.db.query<MessageRow,[string,string,string]>(
      `SELECT seq,message_id,sender_assignment_id,sender_session_id,recipient_repository_id,recipient_thread_id,recipient_role,
         recipient_assignment_id,recipient_session_id,purpose,body,state,created_at FROM messages
       WHERE recipient_kind='seat' AND recipient_repository_id=? AND recipient_thread_id=? AND recipient_role='worker'
         AND message_id GLOB ? ORDER BY seq`).all(repositoryId,threadId,prefix+'*').map(messageFromRow);
  }

  listAllMessages(): readonly MailboxMessageRecord[] {
    const rows = this.db.query<MessageRow, []>(
      `SELECT seq, message_id, sender_assignment_id, sender_session_id,
              recipient_repository_id, recipient_thread_id, recipient_role,
              recipient_assignment_id, recipient_session_id, purpose, body, state, created_at
       FROM messages WHERE recipient_kind='seat' ORDER BY seq ASC`,
    ).all();
    return rows.map(messageFromRow);
  }

  deliverySnapshot(): MailboxDeliverySnapshot {
    return {
      wakes: this.listWakes(),
      actions: this.listActions(),
      slots: this.listSlots(),
      messages: this.listAllMessages(),
      last_dispatcher_error: this.lastDispatcherError(),
    };
  }
}
