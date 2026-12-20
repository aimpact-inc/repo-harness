import { Database } from 'bun:sqlite';
import {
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

export interface MailboxMessageRecord {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly sender_session_id: string;
  readonly recipient: MailboxAssignmentRef;
  readonly recipient_session_id: string;
  readonly purpose: MailboxPurpose;
  readonly body: string;
  readonly state: MailboxMessageState;
  readonly created_at: string;
}

export interface MailboxInboxMessageRecord {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly recipient: MailboxAssignmentRef;
  readonly purpose: MailboxPurpose;
  readonly state: MailboxMessageState;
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
  readonly seat: MailboxSeatBinding;
  readonly state: MailboxWakeState;
  readonly created_at: string;
}

export interface MailboxActionRecord {
  readonly action_id: string;
  readonly state: MailboxActionState;
}

export interface MailboxDeliverySnapshot {
  readonly wakes: readonly MailboxWakeRecord[];
  readonly actions: readonly MailboxActionRecord[];
  readonly slots: readonly MailboxExecutionSlot[];
}

interface AssignmentRow {
  readonly assignment_id: string;
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly session_id: string;
  readonly status: 'active' | 'replaced';
}

interface MessageRow {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly sender_session_id: string;
  readonly recipient_repository_id: string;
  readonly recipient_thread_id: string;
  readonly recipient_role: MailboxSeatRole;
  readonly recipient_assignment_id: string;
  readonly recipient_session_id: string;
  readonly purpose: MailboxPurpose;
  readonly body: string;
  readonly state: MailboxMessageState;
  readonly created_at: string;
}

interface InboxMessageRow {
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

interface WakeRow {
  readonly wake_id: string;
  readonly message_id: string;
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: MailboxSeatRole;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly state: MailboxWakeState;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assignments (
  assignment_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'orchestrator', 'gatekeeper')),
  session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'replaced')),
  binding_key_digest TEXT UNIQUE,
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
  repository_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'orchestrator', 'gatekeeper')),
  assignment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'held', 'unavailable')),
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

function messageFromRow(row: MessageRow): MailboxMessageRecord {
  return {
    seq: row.seq,
    message_id: row.message_id,
    sender_assignment_id: row.sender_assignment_id,
    sender_session_id: row.sender_session_id,
    recipient: {
      repository_id: row.recipient_repository_id,
      thread_id: row.recipient_thread_id,
      role: row.recipient_role,
      assignment_id: row.recipient_assignment_id,
    },
    recipient_session_id: row.recipient_session_id,
    purpose: row.purpose,
    body: row.body,
    state: row.state,
    created_at: row.created_at,
  };
}

function inboxMessageFromRow(row: InboxMessageRow): MailboxInboxMessageRecord {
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

function wakeFromRow(row: WakeRow): MailboxWakeRecord {
  return {
    wake_id: row.wake_id,
    message_id: row.message_id,
    seat: {
      repository_id: row.repository_id,
      thread_id: row.thread_id,
      role: row.role,
      assignment_id: row.assignment_id,
      session_id: row.session_id,
    },
    state: row.state,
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
  readonly created_at: string;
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

  constructor(databasePath: string) {
    this.db = new Database(databasePath);
    this.db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  registerAssignment(input: RegisterAssignmentInput, bindingKeyDigest: string): MailboxAssignment {
    const run = this.db.transaction(() => {
      const replaced = this.db.query<AssignmentRow, [string, string, string]>(
        `SELECT assignment_id, repository_id, thread_id, role, session_id, status
         FROM assignments
         WHERE repository_id = ? AND thread_id = ? AND role = ? AND status = 'active'`,
      ).all(input.repository_id, input.thread_id, input.role);
      for (const old of replaced) {
        this.db.query<null, [string]>(
          `UPDATE assignments SET status = 'replaced', binding_key_digest = NULL WHERE assignment_id = ?`,
        ).run(old.assignment_id);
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
      this.db.query<null, [string, string, string, string, string, string, string]>(
        `INSERT INTO assignments
           (assignment_id, repository_id, thread_id, role, session_id, status, binding_key_digest, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      ).run(
        input.assignment_id,
        input.repository_id,
        input.thread_id,
        input.role,
        input.session_id,
        bindingKeyDigest,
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
    const row = this.db.query<AssignmentRow, [string, string, string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status
       FROM assignments
       WHERE repository_id = ? AND thread_id = ? AND role = ? AND status = 'active'
       LIMIT 1`,
    ).get(repositoryId, threadId, role);
    return row ? seatFromAssignment(row) : null;
  }

  findSeatByAssignmentId(assignmentId: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status
       FROM assignments
       WHERE assignment_id = ?
       LIMIT 1`,
    ).get(assignmentId);
    return row ? seatFromAssignment(row) : null;
  }

  findActiveSeatByBindingDigest(digest: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status
       FROM assignments
       WHERE binding_key_digest = ? AND status = 'active'
       LIMIT 1`,
    ).get(digest);
    return row ? seatFromAssignment(row) : null;
  }

  findActiveSeatByAssignmentId(assignmentId: string): MailboxSeatBinding | null {
    const row = this.db.query<AssignmentRow, [string]>(
      `SELECT assignment_id, repository_id, thread_id, role, session_id, status
       FROM assignments
       WHERE assignment_id = ? AND status = 'active'
       LIMIT 1`,
    ).get(assignmentId);
    return row ? seatFromAssignment(row) : null;
  }

  bindSession(assignmentId: string, sessionId: string): MailboxSeatBinding {
    this.db.query<null, [string, string]>(
      `UPDATE assignments
       SET session_id = ?
       WHERE assignment_id = ? AND status = 'active'`,
    ).run(sessionId, assignmentId);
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

  listMessages(assignmentId: string, cursor: number, state: MailboxMessageState | null): readonly MailboxMessageRecord[] {
    const select = `SELECT seq, message_id, sender_assignment_id, sender_session_id,
              recipient_repository_id, recipient_thread_id, recipient_role,
              recipient_assignment_id, recipient_session_id, purpose, body, state, created_at
       FROM messages WHERE recipient_assignment_id = ? AND seq > ?`;
    const rows = state === null
      ? this.db.query<MessageRow, [string, number]>(`${select} ORDER BY seq ASC`).all(assignmentId, cursor)
      : this.db.query<MessageRow, [string, number, MailboxMessageState]>(`${select} AND state = ? ORDER BY seq ASC`).all(assignmentId, cursor, state);
    return rows.map(messageFromRow);
  }

  listInboxMessages(assignmentId: string, cursor: number, limit: number): MailboxInboxPage {
    const rows = this.db.query<InboxMessageRow, [string, number, number]>(
      `SELECT seq, message_id, sender_assignment_id,
              recipient_repository_id, recipient_thread_id, recipient_role, recipient_assignment_id,
              purpose, state, created_at
       FROM messages
       WHERE recipient_assignment_id = ? AND seq > ? AND state = 'queued'
       ORDER BY seq ASC LIMIT ?`,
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

  insertWake(wake: MailboxWakeRecord): MailboxWakeRecord {
    this.db.query<null, [string, string, string, string, string, string, string, string, string]>(
      `INSERT INTO wakes
         (wake_id, message_id, repository_id, thread_id, role, assignment_id, session_id, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      wake.wake_id,
      wake.message_id,
      wake.seat.repository_id,
      wake.seat.thread_id,
      wake.seat.role,
      wake.seat.assignment_id,
      wake.seat.session_id,
      wake.state,
      wake.created_at,
    );
    return this.findWake(wake.wake_id)!;
  }

  findWake(wakeId: string): MailboxWakeRecord | null {
    const row = this.db.query<WakeRow, [string]>(
      `SELECT wake_id, message_id, repository_id, thread_id, role, assignment_id, session_id, state, created_at
       FROM wakes WHERE wake_id = ?`,
    ).get(wakeId);
    return row ? wakeFromRow(row) : null;
  }

  setWakeState(wakeId: string, state: MailboxWakeState): MailboxWakeRecord {
    this.db.query<null, [string, string]>(
      `UPDATE wakes SET state = ? WHERE wake_id = ?`,
    ).run(state, wakeId);
    return this.findWake(wakeId)!;
  }

  listWakes(): readonly MailboxWakeRecord[] {
    const rows = this.db.query<WakeRow, []>(
      `SELECT wake_id, message_id, repository_id, thread_id, role, assignment_id, session_id, state, created_at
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

  deliverySnapshot(): MailboxDeliverySnapshot {
    return { wakes: this.listWakes(), actions: this.listActions(), slots: this.listSlots() };
  }
}
