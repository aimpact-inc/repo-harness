-- Exact released 0.46 mailbox schema (1d96e0f8), before logical PM inbox.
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
PRAGMA user_version=1;
