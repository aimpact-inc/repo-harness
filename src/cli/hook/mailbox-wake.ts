import type { RouteHost } from './route-registry';

export const MAILBOX_WAKE_MESSAGE = '[rh-wake]';

/**
 * `native_wake_open` means the A0 matrix has no run evidence for the native
 * route of this host. `wake_mode_unavailable` means no usable route exists.
 */
export type WakeReason = 'native_wake_open' | 'wake_mode_unavailable';
export type WakeMode = 'native' | 'herdr_fallback' | 'unavailable';

export type NativeWakeTransport = 'mcp_channel' | 'command' | 'extension_send_message';

export type NativeWakePlan =
  | { readonly host: 'claude'; readonly transport: 'mcp_channel'; readonly serverArgv: readonly string[] }
  | { readonly host: 'codex'; readonly transport: 'command'; readonly argv: readonly string[] }
  | { readonly host: 'pi'; readonly transport: 'extension_send_message' }
  | { readonly host: 'antigravity'; readonly transport: 'command'; readonly argv: readonly string[] };

export interface WakeAdapterInput {
  readonly sessionId?: string | null;
  readonly herdrAddress?: string | null;
}

export interface WakeRoute {
  readonly host: RouteHost;
  readonly mode: WakeMode;
  readonly reason?: WakeReason;
  readonly transport?: NativeWakeTransport | 'herdr_send';
  /** Command argv for command transports. */
  readonly argv?: readonly string[];
}

/** A0 native-wake columns that still lack a qualifying run. */
const NATIVE_WAKE_OPEN_HOSTS: ReadonlySet<RouteHost> = new Set<RouteHost>(['claude', 'antigravity']);

/**
 * Build the native wake plan for each host from the A0 matrix and the PRD
 * table. An open column still has a plan, but the recorded route selects the
 * Herdr fallback until the column closes.
 */
export function buildNativeWakePlan(host: RouteHost, sessionId: string | null | undefined): NativeWakePlan | null {
  const nativeId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
  switch (host) {
    case 'claude':
      return { host, transport: 'mcp_channel', serverArgv: ['rh', 'mail', 'mcp'] };
    case 'pi':
      return { host, transport: 'extension_send_message' };
    case 'codex':
      return nativeId === null
        ? null
        : { host, transport: 'command', argv: ['codex', 'queue', '--thread', nativeId, '--message', MAILBOX_WAKE_MESSAGE] };
    case 'antigravity':
      return nativeId === null
        ? null
        : { host, transport: 'command', argv: ['agy', '--server', '--conversation', nativeId, '-i', MAILBOX_WAKE_MESSAGE] };
    default:
      return null;
  }
}

/**
 * Select the recorded wake route. A host whose native column is still Open
 * uses the Herdr fallback with its reason instead of guessing a native route.
 */
export function resolveWakeRoute(host: RouteHost, input: WakeAdapterInput = {}): WakeRoute {
  if (NATIVE_WAKE_OPEN_HOSTS.has(host)) {
    const address = typeof input.herdrAddress === 'string' && input.herdrAddress.length > 0 ? input.herdrAddress : null;
    if (address === null) return { host, mode: 'unavailable', reason: 'wake_mode_unavailable' };
    return {
      host,
      mode: 'herdr_fallback',
      reason: 'native_wake_open',
      transport: 'herdr_send',
      argv: ['hc', 'send', '--', address, MAILBOX_WAKE_MESSAGE],
    };
  }
  const plan = buildNativeWakePlan(host, input.sessionId);
  if (plan === null || plan === undefined) return { host, mode: 'unavailable', reason: 'wake_mode_unavailable' };
  if (plan.transport === 'extension_send_message') {
    return { host, mode: 'native', transport: plan.transport };
  }
  return {
    host,
    mode: 'native',
    transport: plan.transport,
    argv: plan.transport === 'command' ? plan.argv : plan.serverArgv,
  };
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
  readonly turn: WakeTurnEvidence;
  /** An ACK, a timeout or a new session is not proof about the submission. */
  readonly acknowledged?: boolean;
  readonly timedOut?: boolean;
  readonly sessionChanged?: boolean;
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
  /** Only a confirmed turn end releases the persisted execution slot. */
  readonly keepLease: boolean;
  readonly reason: LeaseRecoveryReason;
}

/**
 * Recover an execution-slot lease stored before a crash. Proof that the wake
 * was not submitted resumes the same lease; unknown submission keeps it.
 */
export function decideLeaseRecovery(evidence: LeaseRecoveryEvidence): LeaseRecoveryDecision {
  if (evidence.submission === 'not_submitted') {
    return { action: 'resume_submission', keepLease: true, reason: 'wake_not_submitted' };
  }
  if (evidence.submission === 'failed') {
    return { action: 'retry_submission', keepLease: true, reason: 'submit_failed' };
  }
  if (evidence.submission === 'unknown') {
    return { action: 'keep_lease', keepLease: true, reason: 'submission_unknown' };
  }
  switch (evidence.turn) {
    case 'ended': return { action: 'release_lease', keepLease: false, reason: 'turn_end_confirmed' };
    case 'not_started': return { action: 'keep_lease', keepLease: true, reason: 'submitted_not_started' };
    case 'running': return { action: 'keep_lease', keepLease: true, reason: 'running' };
    case 'gone': return { action: 'recover_session', keepLease: true, reason: 'session_gone' };
    case 'unknown': return { action: 'check_session_and_turn', keepLease: true, reason: 'turn_unknown' };
  }
}
