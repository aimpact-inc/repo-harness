export const MAILBOX_WAKE_MESSAGE = '[rh-wake]';

export type MailboxHost = 'claude' | 'codex' | 'pi' | 'antigravity';
export type MailboxWakeMode = 'native' | 'herdr_fallback' | 'unavailable';
export type MailboxWakeReason = 'native_wake_open' | 'wake_mode_unavailable';
export type MailboxWakeTransport = 'command' | 'extension_send_message' | 'herdr_send';
export type MailboxWakeSubmission = 'not_attempted' | 'submitting' | 'submitted' | 'failed' | 'unknown';

export interface MailboxWakeTarget {
  readonly host: MailboxHost | null;
  readonly native_session_id: string | null;
  readonly hc_address: string | null;
}

export interface MailboxWakeRoute {
  readonly mode: MailboxWakeMode;
  readonly reason: MailboxWakeReason | null;
  readonly transport?: MailboxWakeTransport;
  readonly argv?: readonly string[];
  readonly hc_address?: string;
}

function nonEmpty(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Select the wake route from the recorded host, native session id and Herdr
 * address. Claude Channel and the agy shared server are still open in A0 and
 * nothing selects them; their columns use the recorded Herdr fallback.
 */
export function resolveMailboxWakeRoute(target: MailboxWakeTarget): MailboxWakeRoute {
  const host = target.host;
  if (host === null) return { mode: 'unavailable', reason: 'wake_mode_unavailable' };
  if (host === 'claude' || host === 'antigravity') {
    const address = nonEmpty(target.hc_address);
    if (address === null) return { mode: 'unavailable', reason: 'wake_mode_unavailable' };
    return { mode: 'herdr_fallback', reason: 'native_wake_open', transport: 'herdr_send', hc_address: address };
  }
  if (host === 'codex') {
    const nativeId = nonEmpty(target.native_session_id);
    if (nativeId === null) return { mode: 'unavailable', reason: 'wake_mode_unavailable' };
    return {
      mode: 'native',
      reason: null,
      transport: 'command',
      argv: ['codex', 'queue', '--thread', nativeId, '--message', MAILBOX_WAKE_MESSAGE],
    };
  }
  if (host === 'pi') return { mode: 'native', reason: null, transport: 'extension_send_message' };
  return { mode: 'unavailable', reason: 'wake_mode_unavailable' };
}

export type WakeRunState =
  | 'submit_failed'
  | 'submitted_not_started'
  | 'running'
  | 'acknowledged'
  | 'outcome_unknown'
  | 'session_gone';

export type WakeResendAction =
  | 'retry'
  | 'wait'
  | 'no_new_wake'
  | 'stop_redelivery'
  | 'check_session_and_turn'
  | 'start_recovery';

/** Resend follows run state; a timeout alone never causes a second wake. */
export function wakeResendAction(state: WakeRunState): WakeResendAction {
  switch (state) {
    case 'submit_failed': return 'retry';
    case 'submitted_not_started': return 'wait';
    case 'running': return 'no_new_wake';
    case 'acknowledged': return 'stop_redelivery';
    case 'outcome_unknown': return 'check_session_and_turn';
    case 'session_gone': return 'start_recovery';
  }
}

export type WakeSubmissionProof = 'not_submitted' | 'failed' | 'submitted' | 'unknown';
export type WakeTurnEvidence = 'not_started' | 'running' | 'ended' | 'gone' | 'unknown';

export interface LeaseRecoveryEvidence {
  readonly submission: WakeSubmissionProof;
  readonly turn?: WakeTurnEvidence;
  /** ACK, a timeout or a new session is not proof about the submission. */
  readonly acknowledged?: boolean;
  readonly timed_out?: boolean;
  readonly session_changed?: boolean;
  readonly session_current?: boolean;
}

export type LeaseRecoveryAction =
  | 'resume_submission'
  | 'retry_submission'
  | 'release_lease'
  | 'keep_lease'
  | 'check_session_and_turn'
  | 'recover_session';

export type LeaseRecoveryReason =
  | 'wake_not_submitted'
  | 'submit_failed'
  | 'turn_end_confirmed'
  | 'submitted_not_started'
  | 'running'
  | 'submission_unknown'
  | 'turn_unknown'
  | 'session_gone';

export interface LeaseRecoveryDecision {
  readonly action: LeaseRecoveryAction;
  readonly keepLease: boolean;
  readonly reason: LeaseRecoveryReason;
}

/**
 * Recover an execution-slot lease stored before a crash. A wake that was not
 * submitted continues under the same lease; an unknown submission keeps the
 * lease until session and turn evidence confirm its end.
 */
export function decideLeaseRecovery(evidence: LeaseRecoveryEvidence): LeaseRecoveryDecision {
  if (evidence.submission === 'not_submitted') {
    return { action: 'resume_submission', keepLease: true, reason: 'wake_not_submitted' };
  }
  if (evidence.submission === 'failed') {
    return { action: 'retry_submission', keepLease: true, reason: 'submit_failed' };
  }
  if (evidence.submission === 'unknown') {
    return { action: 'check_session_and_turn', keepLease: true, reason: 'submission_unknown' };
  }
  if (evidence.session_changed === true || evidence.session_current === false) {
    return { action: 'keep_lease', keepLease: true, reason: 'turn_unknown' };
  }
  switch (evidence.turn ?? 'unknown') {
    case 'ended': return { action: 'release_lease', keepLease: false, reason: 'turn_end_confirmed' };
    case 'not_started': return { action: 'keep_lease', keepLease: true, reason: 'submitted_not_started' };
    case 'running': return { action: 'keep_lease', keepLease: true, reason: 'running' };
    case 'gone': return { action: 'recover_session', keepLease: true, reason: 'session_gone' };
    case 'unknown': return { action: 'check_session_and_turn', keepLease: true, reason: 'turn_unknown' };
  }
}
