// The Supervisor's restart decision for the orchestrator seat. Every fact comes from its producer; a fact that nobody
// can prove holds the restart.
import type { MailboxHost } from '../mailbox-wake';
import { advisorTurnState } from './advisor-turn-state';
import { EXECUTION_SLOT_KEEP_REASON, executionSlotKeepReason, type ExecutionSlotState } from './execution-slots';
import { seatResetTranscriptBytes, seatSoftRestartBytes, type SeatSessionHost } from './seat-reset';

/** `unknown`: the producer could not observe the fact, so it is not proven absent. */
export type EvidenceFlag = 'none' | 'present' | 'unknown';

/** The active mailbox assignment of the one orchestrator of a repository. */
export interface OrchestratorBinding {
  readonly repository_id: string;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly host: MailboxHost | null;
  readonly hc_address: string | null;
  /** Mail in state `queued`. A relaunch registers a new assignment, and that supersedes this mail. */
  readonly queued_mail: boolean;
}

export type OrchestratorBindingRead =
  | { readonly status: 'observed'; readonly binding: OrchestratorBinding | null }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The orchestrator's explicit confirmation, written after it inspected its own pane. */
export interface OrchestratorInputCheck {
  /** The latest input sequence that the orchestrator had read and checked. */
  readonly input_sequence: number;
  /** The hc `turn` at the confirmation, while the seat was `working`. hc raises it by one when the status leaves `working`. */
  readonly working_turn: number;
  /** Owner text in the input box that is not submitted. */
  readonly pending_owner_input: EvidenceFlag;
  /** A prompt or dialog that waits for an answer in the pane. */
  readonly open_interaction: EvidenceFlag;
}

/** The local input of one exact session in one terminal. Evidence of another session proves nothing about this one. */
export interface OrchestratorOwnerEvidence {
  readonly hc_address: string;
  readonly session_id: string;
  /** The monotone count of submitted local input in this session, from the UserPromptSubmit hook. */
  readonly latest_input_sequence: number;
  /** Null when this session has no confirmation. */
  readonly check: OrchestratorInputCheck | null;
}

export type OrchestratorOwnerRead =
  | { readonly status: 'observed'; readonly evidence: OrchestratorOwnerEvidence }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface OrchestratorTerminal {
  readonly address: string;
  readonly live: boolean;
  readonly seat: string | null;
  readonly repository_id: string | null;
  readonly status: string | null;
  /** When the status word last changed; null when hc omits it. */
  readonly status_ms: number | null;
  readonly turn: number;
}

/** The facts that must still hold in the same synchronous step as a typed reset command. */
export interface OrchestratorLiveEvidence {
  readonly repository_id: string;
  readonly binding: OrchestratorBinding | null;
  readonly terminal: OrchestratorTerminal;
  readonly slot: ExecutionSlotState;
  readonly owner: OrchestratorOwnerRead;
  /** Open `rh ask` questions of the repository. */
  readonly open_questions: EvidenceFlag;
}

/**
 * The reset request of the session's own transcript. `running`: a live process holds its claim. `attempted`: an earlier
 * run typed keys and no new session is recorded, so a retry could reset twice.
 */
export interface OrchestratorRestartRequest {
  readonly state: 'none' | 'open' | 'released' | 'running' | 'attempted';
  readonly requested_at_ms: number | null;
}

export interface OrchestratorRestartInput extends OrchestratorLiveEvidence {
  readonly session: {
    readonly host: SeatSessionHost;
    readonly session_id: string | null;
    readonly transcript_bytes: number | null;
  } | null;
  readonly request: OrchestratorRestartRequest;
}

/** `hard`: the Stop hook asked at the size cap. `soft`: the Supervisor may restart early, with the stricter conditions. */
export type OrchestratorRestartLevel = 'hard' | 'soft';

export type OrchestratorLiveHold =
  | 'binding_unknown' | 'host_unknown' | 'host_codex' | 'terminal_mismatch' | 'turn_running' | 'turn_unknown'
  | typeof EXECUTION_SLOT_KEEP_REASON[keyof typeof EXECUTION_SLOT_KEEP_REASON]
  | 'mail_queued' | 'owner_evidence_unknown' | 'owner_check_stale' | 'owner_line_unchecked' | 'owner_input_pending' | 'interaction_open' | 'interaction_unknown';

export type OrchestratorRestartHold = OrchestratorLiveHold
  | 'session_unknown' | 'session_mismatch' | 'transcript_size_unknown' | 'below_watermark'
  | 'request_released' | 'reset_running' | 'reset_outcome_unknown' | 'turn_end_unconfirmed';

export type OrchestratorRestartDecision =
  | { readonly action: 'restart'; readonly level: OrchestratorRestartLevel }
  | { readonly action: 'hold'; readonly reason: OrchestratorRestartHold };

/** The seat is the one bound orchestrator and its turn is over: the part of the gate that no size changes. */
function seatHold({ repository_id, binding, terminal, slot }: OrchestratorLiveEvidence): OrchestratorLiveHold | null {
  if (binding === null || binding.repository_id !== repository_id) return 'binding_unknown';
  if (binding.host === null) return 'host_unknown';
  if (binding.host === 'codex') return 'host_codex';
  if (!terminal.live || terminal.address !== binding.hc_address || terminal.seat !== 'orchestrator' || terminal.repository_id !== repository_id) {
    return 'terminal_mismatch';
  }
  const turn = advisorTurnState(terminal.status);
  if (turn !== 'over') return turn === 'running' ? 'turn_running' : 'turn_unknown';
  return executionSlotKeepReason(slot) ?? (binding.queued_mail ? 'mail_queued' : null);
}

/** Typed keys go into the input box or an open dialog, so both levels need these pane facts. */
function paneHold(check: OrchestratorInputCheck): OrchestratorLiveHold | null {
  if (check.pending_owner_input !== 'none') return check.pending_owner_input === 'present' ? 'owner_input_pending' : 'owner_evidence_unknown';
  if (check.open_interaction !== 'none') return check.open_interaction === 'present' ? 'interaction_open' : 'interaction_unknown';
  return null;
}

function ownerHold(level: OrchestratorRestartLevel, { binding, terminal, owner, open_questions }: OrchestratorLiveEvidence): OrchestratorLiveHold | null {
  if (owner.status === 'unavailable') return 'owner_evidence_unknown';
  const { hc_address, session_id, latest_input_sequence, check } = owner.evidence;
  if (hc_address !== terminal.address || session_id !== binding?.session_id) return 'owner_evidence_unknown';
  if (check === null || check.input_sequence < latest_input_sequence) return 'owner_line_unchecked';
  // The checked turn must be the turn that just ended: a later turn or a `blocked` pause raises the hc turn again.
  if (check.input_sequence > latest_input_sequence || terminal.turn !== check.working_turn + 1) return 'owner_check_stale';
  const pane = paneHold(check);
  if (pane !== null || level === 'hard' || open_questions === 'none') return pane;
  return open_questions === 'present' ? 'interaction_open' : 'interaction_unknown';
}

/** The reason not to type into the seat now, or null. The reset calls it again right before its keys. */
export function orchestratorLiveHold(level: OrchestratorRestartLevel, evidence: OrchestratorLiveEvidence): OrchestratorLiveHold | null {
  return seatHold(evidence) ?? ownerHold(level, evidence);
}

const REQUEST_HOLD = {
  released: 'request_released', running: 'reset_running', attempted: 'reset_outcome_unknown',
} as const satisfies Record<Exclude<OrchestratorRestartRequest['state'], 'none' | 'open'>, OrchestratorRestartHold>;

/** Only the session size can start a restart; an idle seat below the soft watermark always stays. */
export function decideOrchestratorRestart(input: OrchestratorRestartInput): OrchestratorRestartDecision {
  const hold = (reason: OrchestratorRestartHold): OrchestratorRestartDecision => ({ action: 'hold', reason });
  const { binding, session, request, terminal } = input;
  const seat = seatHold(input);
  if (seat !== null) return hold(seat);
  if (session === null) return hold('session_unknown');
  const { host } = session;
  if (host === 'codex' || host !== binding!.host || session.session_id !== binding!.session_id) return hold('session_mismatch');
  const bytes = session.transcript_bytes;
  if (bytes === null) return hold('transcript_size_unknown');
  if (bytes < seatSoftRestartBytes(host)) return hold('below_watermark');
  if (request.state !== 'none' && request.state !== 'open') return hold(REQUEST_HOLD[request.state]);
  // The turn that holds the request must end after it. It also leaves one attempt for each ended turn after a refused reset.
  if (request.state === 'open' && !(request.requested_at_ms !== null && terminal.status_ms !== null && terminal.status_ms > request.requested_at_ms)) {
    return hold('turn_end_unconfirmed');
  }
  const level = request.state === 'open' && bytes >= seatResetTranscriptBytes(host) ? 'hard' : 'soft';
  const owner = ownerHold(level, input);
  return owner === null ? { action: 'restart', level } : hold(owner);
}
