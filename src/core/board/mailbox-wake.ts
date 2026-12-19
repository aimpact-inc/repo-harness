export const MAILBOX_WAKE_MESSAGE = '[rh-wake]';

export type MailboxHost = 'claude' | 'codex' | 'pi' | 'antigravity';
export type MailboxWakeMode = 'native' | 'herdr_fallback' | 'unavailable';
export type MailboxWakeReason = 'native_wake_open' | 'wake_mode_unavailable' | 'turn_end_unobservable';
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
    if (nonEmpty(target.hc_address) === null) return { mode: 'unavailable', reason: 'turn_end_unobservable' };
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


export const WAKE_RETRY_BASE_MS = 1_000;
export const WAKE_RETRY_MAX_MS = 60_000;

/** An explicit failure waits an exponentially growing delay, capped for a stuck host. */
export function wakeRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(30, attempts - 1));
  return Math.min(WAKE_RETRY_MAX_MS, WAKE_RETRY_BASE_MS * (2 ** exponent));
}
