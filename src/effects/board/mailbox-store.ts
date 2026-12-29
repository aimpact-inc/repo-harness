import { Database } from 'bun:sqlite';
import {
  ADVISORY_FIELD_LIMITS,
  ADVISORY_MAX_PER_SUBJECT_DIGEST,
  renderTrustedAdvisoryBatch,
  sanitizeAdvisoryField,
  type AdvisoryAckDisposition,
  type AdvisoryApplicability,
  type AdvisoryDelivery,
  type AdvisoryDependency,
  type AdvisoryDisposition,
  type AdvisoryKind,
  type AdvisorySubject,
  type ClaimedAdvisoryViewV1,
  type ConversationAdvisoryMetricsV1,
  type ConversationAdvisoryViewV1,
} from '../../core/board/advisory';
import type { BbsCountsV1 } from '../../core/board/bbs';
import {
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

interface AdvisoryRow {
  readonly advisory_id: string;
  readonly repository_id: string;
  readonly assignment_id: string;
  readonly observer_model: string;
  readonly kind: AdvisoryKind;
  readonly base_sha: string;
  readonly subject_path: string;
  readonly content_digest: string;
  readonly hunk_digest: string;
  readonly dependencies_json: string;
  readonly invariant: string;
  readonly trigger: string;
  readonly expected: string;
  readonly observed: string;
  readonly applicability: AdvisoryApplicability;
  readonly delivery: AdvisoryDelivery;
  readonly disposition: AdvisoryDisposition;
  readonly ttl_ms: number;
  readonly created_at: string;
  readonly expires_at: number;
}

export interface AdvisoryRecord {
  readonly advisory_id: string;
  readonly repository_id: string;
  readonly assignment_id: string;
  readonly observer_model: string;
  readonly kind: AdvisoryKind;
  readonly subject: AdvisorySubject;
  readonly invariant: string;
  readonly trigger: string;
  readonly expected: string;
  readonly observed: string;
  readonly applicability: AdvisoryApplicability;
  readonly delivery: AdvisoryDelivery;
  readonly disposition: AdvisoryDisposition;
  readonly ttl_ms: number;
  readonly created_at: string;
  readonly expires_at: number;
}

export interface SubmitAdvisoryInput {
  readonly advisory_id: string;
  readonly repository_id: string;
  readonly assignment_id: string;
  readonly observer_model: string;
  readonly kind: AdvisoryKind;
  readonly subject: AdvisorySubject;
  readonly invariant: string;
  readonly trigger: string;
  readonly expected: string;
  readonly observed: string;
  readonly ttl_ms: number;
  readonly now_ms?: number;
}

export type SubmitAdvisoryResult =
  | { readonly status: 'created' | 'deduplicated'; readonly advisory: AdvisoryRecord }
  | { readonly status: 'conflict' };

export interface ClaimAdvisoriesInput {
  readonly assignment_id: string;
  readonly session_id: string;
  readonly file_digests: Readonly<Record<string, string | null>>;
  readonly limit: number;
  readonly now_ms?: number;
}

export interface ClaimAdvisoriesResult {
  readonly advisories: readonly ClaimedAdvisoryViewV1[];
  readonly rendered_context: string | null;
}

export interface AckAdvisoryResult {
  readonly advisory_id: string;
  readonly applicability: AdvisoryApplicability;
  readonly delivery: AdvisoryDelivery;
  readonly disposition: AdvisoryDisposition;
}

export interface ConversationAdvisoriesResult {
  readonly advisories: readonly ConversationAdvisoryViewV1[];
  readonly metrics: ConversationAdvisoryMetricsV1;
}

export const MAILBOX_SCHEMA_VERSION = 1;
export const MAILBOX_BUSY_TIMEOUT_MS = 2_000;

export class MailboxStoreError extends Error {
  readonly code = 'mailbox_database_version_unsupported';

  constructor(readonly databasePath: string, readonly foundVersion: number) {
    super(`mailbox_database_version_unsupported: ${databasePath} has schema version ${foundVersion}; this daemon requires version ${MAILBOX_SCHEMA_VERSION}`);
    this.name = 'MailboxStoreError';
  }
}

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
CREATE TABLE IF NOT EXISTS messages (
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
CREATE TABLE IF NOT EXISTS advisories (
  advisory_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  observer_model TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('warning', 'counterexample')),
  base_sha TEXT NOT NULL,
  subject_path TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  hunk_digest TEXT NOT NULL,
  dependencies_json TEXT NOT NULL,
  invariant TEXT NOT NULL,
  trigger TEXT NOT NULL,
  expected TEXT NOT NULL,
  observed TEXT NOT NULL,
  applicability TEXT NOT NULL CHECK (applicability IN ('current', 'superseded', 'expired')),
  delivery TEXT NOT NULL CHECK (delivery IN ('pending', 'emitted', 'acknowledged')),
  disposition TEXT NOT NULL CHECK (disposition IN ('open', 'accepted', 'dismissed', 'verified')),
  ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (assignment_id, subject_path, content_digest, hunk_digest)
);
CREATE INDEX IF NOT EXISTS advisories_assignment_state
  ON advisories(assignment_id, applicability, delivery);
CREATE TABLE IF NOT EXISTS advisory_claims (
  assignment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  advisory_id TEXT NOT NULL,
  PRIMARY KEY (assignment_id, session_id, advisory_id),
  FOREIGN KEY (advisory_id) REFERENCES advisories(advisory_id) ON DELETE CASCADE
);
`;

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

const ADVISORY_COLUMNS = `advisory_id, repository_id, assignment_id, observer_model, kind, base_sha, subject_path,
  content_digest, hunk_digest, dependencies_json, invariant, trigger, expected, observed,
  applicability, delivery, disposition, ttl_ms, created_at, expires_at`;

function parseDependencies(json: string): readonly AdvisoryDependency[] {
  return JSON.parse(json) as readonly AdvisoryDependency[];
}

function advisoryFromRow(row: AdvisoryRow): AdvisoryRecord {
  return {
    advisory_id: row.advisory_id,
    repository_id: row.repository_id,
    assignment_id: row.assignment_id,
    observer_model: row.observer_model,
    kind: row.kind,
    subject: {
      base_sha: row.base_sha,
      path: row.subject_path,
      content_digest: row.content_digest,
      hunk_digest: row.hunk_digest,
      dependencies: parseDependencies(row.dependencies_json),
    },
    invariant: row.invariant,
    trigger: row.trigger,
    expected: row.expected,
    observed: row.observed,
    applicability: row.applicability,
    delivery: row.delivery,
    disposition: row.disposition,
    ttl_ms: row.ttl_ms,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

function claimedAdvisoryFromRow(row: AdvisoryRow): ClaimedAdvisoryViewV1 {
  return {
    advisory_id: row.advisory_id,
    kind: row.kind,
    path: row.subject_path,
    content_digest: row.content_digest,
    invariant: row.invariant,
    trigger: row.trigger,
    expected: row.expected,
    observed: row.observed,
    created_at: row.created_at,
  };
}

function conversationAdvisoryFromRow(row: AdvisoryRow): ConversationAdvisoryViewV1 {
  return {
    advisory_id: row.advisory_id,
    observer_model: row.observer_model,
    kind: row.kind,
    path: row.subject_path,
    content_digest: row.content_digest,
    invariant: row.invariant,
    trigger: row.trigger,
    observed: row.observed,
    applicability: row.applicability,
    delivery: row.delivery,
    disposition: row.disposition,
    created_at: row.created_at,
  };
}

function advisorySemanticKey(invariant: string, trigger: string): string {
  return `${sanitizeAdvisoryField(invariant, ADVISORY_FIELD_LIMITS.invariant).toLowerCase()}\0${sanitizeAdvisoryField(trigger, ADVISORY_FIELD_LIMITS.trigger).toLowerCase()}`;
}

function isAdvisorySupersededByDigests(
  row: AdvisoryRow,
  fileDigests: Readonly<Record<string, string | null>>,
): boolean {
  if (Object.hasOwn(fileDigests, row.subject_path) && fileDigests[row.subject_path] !== row.content_digest) {
    return true;
  }
  for (const dependency of parseDependencies(row.dependencies_json)) {
    if (Object.hasOwn(fileDigests, dependency.path) && fileDigests[dependency.path] !== dependency.content_digest) {
      return true;
    }
  }
  return false;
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
      } else if (version === 0 && tables === 0) {
        this.db.transaction(() => {
          this.db.exec(SCHEMA);
          this.db.exec(`PRAGMA user_version = ${MAILBOX_SCHEMA_VERSION};`);
        })();
      } else {
        this.db.close();
        throw new MailboxStoreError(databasePath, version);
      }
    } catch (error) {
      try { this.db.close(); } catch { /* the invalid database is already closed */ }
      throw error;
    }
  }

  close(): void {
    this.db.close();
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
       WHERE recipient_assignment_id = ? AND state IN ('queued', 'acknowledged') LIMIT 1`,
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
          `SELECT message_id, state FROM messages WHERE recipient_assignment_id = ?`,
        ).all(old.assignment_id);
        for (const message of oldMessages) {
          if (message.state !== 'queued') continue;
          this.db.query<null, [string]>(
            `UPDATE messages SET state = 'superseded' WHERE message_id = ?`,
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
                WHERE m2.recipient_assignment_id = a.assignment_id AND m2.state = 'queued'
                ORDER BY m2.seq ASC LIMIT 1) AS message_id,
              MAX(m.seq) AS max_seq
       FROM messages m
       JOIN assignments a ON a.assignment_id = m.recipient_assignment_id AND a.status = 'active'
       WHERE m.state = 'queued'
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
                WHERE recipient_assignment_id = ? AND state = 'queued'
                ORDER BY seq ASC LIMIT 1) AS message_id,
              MAX(seq) AS max_seq
       FROM messages WHERE recipient_assignment_id = ? AND state = 'queued'`,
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
         (message_id, sender_assignment_id, sender_session_id,
          recipient_repository_id, recipient_thread_id, recipient_role,
          recipient_assignment_id, recipient_session_id, purpose, body, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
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
       FROM messages WHERE message_id = ?`,
    ).get(messageId);
    return row ? messageFromRow(row) : null;
  }

  setMessageState(messageId: string, state: MailboxMessageState): MailboxMessageRecord {
    this.db.query<null, [string, string]>(
      `UPDATE messages SET state = ? WHERE message_id = ?`,
    ).run(state, messageId);
    return this.findMessage(messageId)!;
  }

  findRecipientMessage(messageId: string): MailboxReadMessageRecord | null {
    const row = this.db.query<ReadMessageRow, [string]>(`${READ_MESSAGE} WHERE m.message_id = ?`).get(messageId);
    return row ? readMessageFromRow(row) : null;
  }

  listMessages(assignmentId: string, cursor: number, state: MailboxMessageState | null): readonly MailboxReadMessageRecord[] {
    const select = `${READ_MESSAGE} WHERE m.recipient_assignment_id = ? AND m.seq > ?`;
    const rows = state === null
      ? this.db.query<ReadMessageRow, [string, number]>(`${select} ORDER BY m.seq ASC`).all(assignmentId, cursor)
      : this.db.query<ReadMessageRow, [string, number, MailboxMessageState]>(`${select} AND m.state = ? ORDER BY m.seq ASC`).all(assignmentId, cursor, state);
    return rows.map(readMessageFromRow);
  }

  listInboxMessages(assignmentId: string, cursor: number, limit: number): MailboxInboxPage {
    const rows = this.db.query<InboxMessageRow, [string, number, number]>(
      `SELECT ${RECIPIENT_FIELDS} ${WITH_SENDER}
       WHERE m.recipient_assignment_id = ? AND m.seq > ? AND m.state = 'queued'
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
       WHERE m.recipient_assignment_id = ? AND (m.recipient_session_id = ? OR m.recipient_session_id LIKE 'launch:%')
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

  listAllMessages(): readonly MailboxMessageRecord[] {
    const rows = this.db.query<MessageRow, []>(
      `SELECT seq, message_id, sender_assignment_id, sender_session_id,
              recipient_repository_id, recipient_thread_id, recipient_role,
              recipient_assignment_id, recipient_session_id, purpose, body, state, created_at
       FROM messages ORDER BY seq ASC`,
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

  findAdvisory(advisoryId: string): AdvisoryRecord | null {
    const row = this.db.query<AdvisoryRow, [string]>(
      `SELECT ${ADVISORY_COLUMNS} FROM advisories WHERE advisory_id = ? LIMIT 1`,
    ).get(advisoryId);
    return row ? advisoryFromRow(row) : null;
  }

  submitAdvisory(input: SubmitAdvisoryInput): SubmitAdvisoryResult {
    const nowMs = input.now_ms ?? Date.now();
    const run = this.db.transaction((): SubmitAdvisoryResult => {
      const idCollision = this.db.query<AdvisoryRow, [string]>(
        `SELECT ${ADVISORY_COLUMNS} FROM advisories WHERE advisory_id = ? LIMIT 1`,
      ).get(input.advisory_id);
      if (idCollision !== null) {
        const sameKey = idCollision.assignment_id === input.assignment_id
          && idCollision.subject_path === input.subject.path
          && idCollision.content_digest === input.subject.content_digest
          && idCollision.hunk_digest === input.subject.hunk_digest;
        return sameKey ? { status: 'deduplicated', advisory: advisoryFromRow(idCollision) } : { status: 'conflict' };
      }

      const duplicate = this.db.query<AdvisoryRow, [string, string, string, string]>(
        `SELECT ${ADVISORY_COLUMNS} FROM advisories
         WHERE assignment_id = ? AND subject_path = ? AND content_digest = ? AND hunk_digest = ?
         LIMIT 1`,
      ).get(input.assignment_id, input.subject.path, input.subject.content_digest, input.subject.hunk_digest);
      if (duplicate !== null) return { status: 'deduplicated', advisory: advisoryFromRow(duplicate) };

      const currentForSubjectDigest = this.db.query<AdvisoryRow, [string, string, string, number]>(
        `SELECT ${ADVISORY_COLUMNS} FROM advisories
         WHERE assignment_id = ? AND subject_path = ? AND content_digest = ?
           AND applicability = 'current' AND expires_at > ?
         ORDER BY rowid ASC`,
      ).all(input.assignment_id, input.subject.path, input.subject.content_digest, nowMs);
      if (currentForSubjectDigest.length > 0) {
        const incomingKey = advisorySemanticKey(input.invariant, input.trigger);
        const semanticMatch = currentForSubjectDigest.find(
          row => advisorySemanticKey(row.invariant, row.trigger) === incomingKey,
        );
        if (semanticMatch !== undefined) {
          return { status: 'deduplicated', advisory: advisoryFromRow(semanticMatch) };
        }
        if (currentForSubjectDigest.length >= ADVISORY_MAX_PER_SUBJECT_DIGEST) {
          return {
            status: 'deduplicated',
            advisory: advisoryFromRow(currentForSubjectDigest[currentForSubjectDigest.length - 1]!),
          };
        }
      }

      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = nowMs + input.ttl_ms;
      this.db.query<null, [string, string, string, string, string, string, string, string, string, string, string, string, string, string, number, string, number]>(
        `INSERT INTO advisories
           (advisory_id, repository_id, assignment_id, observer_model, kind, base_sha, subject_path,
            content_digest, hunk_digest, dependencies_json, invariant, trigger, expected, observed,
            applicability, delivery, disposition, ttl_ms, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', 'pending', 'open', ?, ?, ?)`,
      ).run(
        input.advisory_id,
        input.repository_id,
        input.assignment_id,
        input.observer_model,
        input.kind,
        input.subject.base_sha,
        input.subject.path,
        input.subject.content_digest,
        input.subject.hunk_digest,
        JSON.stringify(input.subject.dependencies),
        input.invariant,
        input.trigger,
        input.expected,
        input.observed,
        input.ttl_ms,
        createdAt,
        expiresAt,
      );
      return { status: 'created', advisory: this.findAdvisory(input.advisory_id)! };
    });
    return run();
  }

  listClaimableAdvisoryPaths(assignmentId: string, sessionId: string): string[] {
    const currentRows = this.db.query<{
      readonly advisory_id: string;
      readonly subject_path: string;
      readonly dependencies_json: string;
      readonly delivery: AdvisoryDelivery;
    }, [string]>(
      `SELECT advisory_id, subject_path, dependencies_json, delivery FROM advisories
       WHERE assignment_id = ? AND applicability = 'current'
       ORDER BY rowid ASC`,
    ).all(assignmentId);
    if (currentRows.length === 0) return [];
    const claimedRows = this.db.query<{ readonly advisory_id: string }, [string, string]>(
      `SELECT advisory_id FROM advisory_claims WHERE assignment_id = ? AND session_id = ?`,
    ).all(assignmentId, sessionId);
    const claimedIds = new Set(claimedRows.map(row => row.advisory_id));
    const paths = new Set<string>();
    for (const row of currentRows) {
      if (claimedIds.has(row.advisory_id) && row.delivery !== 'pending') continue;
      paths.add(row.subject_path);
      for (const dependency of parseDependencies(row.dependencies_json)) {
        paths.add(dependency.path);
      }
    }
    return [...paths];
  }

  claimCurrentAdvisories(input: ClaimAdvisoriesInput): ClaimAdvisoriesResult {
    const nowMs = input.now_ms ?? Date.now();
    const run = this.db.transaction((): ClaimAdvisoriesResult => {
      const currentRows = this.db.query<AdvisoryRow, [string]>(
        `SELECT ${ADVISORY_COLUMNS} FROM advisories
         WHERE assignment_id = ? AND applicability = 'current'
         ORDER BY rowid ASC`,
      ).all(input.assignment_id);
      const claimedRows = this.db.query<{ readonly advisory_id: string }, [string, string]>(
        `SELECT advisory_id FROM advisory_claims WHERE assignment_id = ? AND session_id = ?`,
      ).all(input.assignment_id, input.session_id);
      const claimedIds = new Set(claimedRows.map(row => row.advisory_id));

      const eligible: AdvisoryRow[] = [];
      for (const row of currentRows) {
        const alreadyClaimed = claimedIds.has(row.advisory_id);
        // Preserve recorded applicability on rows already emitted to this session while still checking pending or unclaimed rows.
        if (alreadyClaimed && row.delivery !== 'pending') continue;
        if (isAdvisorySupersededByDigests(row, input.file_digests)) {
          this.db.query<null, [string]>(
            `UPDATE advisories SET applicability = 'superseded' WHERE advisory_id = ?`,
          ).run(row.advisory_id);
          continue;
        }
        if (nowMs >= row.expires_at) {
          this.db.query<null, [string]>(
            `UPDATE advisories SET applicability = 'expired' WHERE advisory_id = ?`,
          ).run(row.advisory_id);
          continue;
        }
        if (!alreadyClaimed) eligible.push(row);
      }

      const candidates = eligible.slice(0, input.limit);
      const rendered = renderTrustedAdvisoryBatch(candidates.map(row => ({
        advisory_id: row.advisory_id,
        kind: row.kind,
        path: row.subject_path,
        content_digest: row.content_digest,
        invariant: row.invariant,
        trigger: row.trigger,
        observed: row.observed,
      })));
      const selected = candidates.slice(0, rendered.count);
      for (const row of selected) {
        this.db.query<null, [string, string, string]>(
          `INSERT INTO advisory_claims (assignment_id, session_id, advisory_id) VALUES (?, ?, ?)`,
        ).run(input.assignment_id, input.session_id, row.advisory_id);
        this.db.query<null, [string]>(
          `UPDATE advisories SET delivery = 'emitted' WHERE advisory_id = ? AND delivery = 'pending'`,
        ).run(row.advisory_id);
      }
      return {
        advisories: selected.map(claimedAdvisoryFromRow),
        rendered_context: rendered.rendered_context,
      };
    });
    return run();
  }

  acknowledgeAdvisory(advisoryId: string, disposition?: AdvisoryAckDisposition): AckAdvisoryResult {
    const run = this.db.transaction((): AckAdvisoryResult => {
      if (disposition !== undefined) {
        this.db.query<null, [string, string]>(
          `UPDATE advisories SET delivery = 'acknowledged', disposition = ? WHERE advisory_id = ?`,
        ).run(disposition, advisoryId);
      } else {
        this.db.query<null, [string]>(
          `UPDATE advisories SET delivery = 'acknowledged' WHERE advisory_id = ?`,
        ).run(advisoryId);
      }
      const updated = this.findAdvisory(advisoryId)!;
      return {
        advisory_id: updated.advisory_id,
        applicability: updated.applicability,
        delivery: updated.delivery,
        disposition: updated.disposition,
      };
    });
    return run();
  }

  listConversationAdvisories(repositoryId: string, assignmentId: string): ConversationAdvisoriesResult {
    const rows = this.db.query<AdvisoryRow, [string, string]>(
      `SELECT ${ADVISORY_COLUMNS} FROM advisories
       WHERE repository_id = ? AND assignment_id = ?
       ORDER BY rowid ASC`,
    ).all(repositoryId, assignmentId);
    let emitted = 0;
    let acknowledged = 0;
    let accepted = 0;
    let supersededBeforeDelivery = 0;
    let expiredBeforeDelivery = 0;
    for (const row of rows) {
      if (row.delivery === 'emitted' || row.delivery === 'acknowledged') emitted += 1;
      if (row.delivery === 'acknowledged') acknowledged += 1;
      if (row.disposition === 'accepted') accepted += 1;
      if (row.applicability === 'superseded' && row.delivery === 'pending') supersededBeforeDelivery += 1;
      if (row.applicability === 'expired' && row.delivery === 'pending') expiredBeforeDelivery += 1;
    }
    return {
      advisories: rows.map(conversationAdvisoryFromRow),
      metrics: {
        total: rows.length,
        emitted,
        acknowledged,
        accepted,
        superseded_before_delivery: supersededBeforeDelivery,
        expired_before_delivery: expiredBeforeDelivery,
      },
    };
  }
}
