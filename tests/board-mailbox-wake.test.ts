import { describe, expect, test } from 'bun:test';
import {
  decideLeaseRecovery,
  MAILBOX_WAKE_MESSAGE,
  resolveMailboxWakeRoute,
  wakeResendAction,
} from '../src/core/board/mailbox-wake';

describe('mailbox wake contract', () => {
  test('selects the A0 wake routes and keeps open columns on the Herdr fallback', () => {
    expect(resolveMailboxWakeRoute({ host: 'codex', native_session_id: 'codex-thread', hc_address: null })).toEqual({
      mode: 'native',
      reason: null,
      transport: 'command',
      argv: ['codex', 'queue', '--thread', 'codex-thread', '--message', MAILBOX_WAKE_MESSAGE],
    });
    expect(resolveMailboxWakeRoute({ host: 'pi', native_session_id: null, hc_address: null })).toEqual({
      mode: 'native',
      reason: null,
      transport: 'extension_send_message',
    });
    for (const host of ['claude', 'antigravity'] as const) {
      expect(resolveMailboxWakeRoute({ host, native_session_id: null, hc_address: 't1' })).toEqual({
        mode: 'herdr_fallback',
        reason: 'native_wake_open',
        transport: 'herdr_send',
        hc_address: 't1',
      });
      expect(resolveMailboxWakeRoute({ host, native_session_id: null, hc_address: null })).toEqual({
        mode: 'unavailable',
        reason: 'wake_mode_unavailable',
      });
    }
    expect(resolveMailboxWakeRoute({ host: 'codex', native_session_id: null, hc_address: 't1' })).toEqual({
      mode: 'unavailable',
      reason: 'wake_mode_unavailable',
    });
    expect(resolveMailboxWakeRoute({ host: null, native_session_id: null, hc_address: 't1' })).toEqual({
      mode: 'unavailable',
      reason: 'wake_mode_unavailable',
    });
  });

  test('resend follows run state and never turns a timeout into a second wake', () => {
    expect(wakeResendAction('submit_failed')).toBe('retry');
    expect(wakeResendAction('submitted_not_started')).toBe('wait');
    expect(wakeResendAction('running')).toBe('no_new_wake');
    expect(wakeResendAction('acknowledged')).toBe('stop_redelivery');
    expect(wakeResendAction('outcome_unknown')).toBe('check_session_and_turn');
    expect(wakeResendAction('session_gone')).toBe('start_recovery');
  });

  test('lease recovery resumes a proven non-submission and keeps an unknown submission without ACK, timeout or a new session as proof', () => {
    expect(decideLeaseRecovery({ submission: 'not_submitted', turn: 'ended', acknowledged: true })).toEqual({
      action: 'resume_submission', keepLease: true, reason: 'wake_not_submitted',
    });
    expect(decideLeaseRecovery({ submission: 'failed', turn: 'unknown' })).toEqual({
      action: 'retry_submission', keepLease: true, reason: 'submit_failed',
    });
    for (const proof of [{ acknowledged: true }, { timed_out: true }, { session_changed: true }]) {
      expect(decideLeaseRecovery({ submission: 'unknown', turn: 'ended', ...proof })).toEqual({
        action: 'check_session_and_turn', keepLease: true, reason: 'submission_unknown',
      });
    }
    expect(decideLeaseRecovery({ submission: 'submitted', turn: 'ended', session_current: true })).toEqual({
      action: 'release_lease', keepLease: false, reason: 'turn_end_confirmed',
    });
    expect(decideLeaseRecovery({ submission: 'submitted', turn: 'ended', session_changed: true })).toEqual({
      action: 'keep_lease', keepLease: true, reason: 'turn_unknown',
    });
    expect(decideLeaseRecovery({ submission: 'submitted', turn: 'running', session_current: true })).toEqual({
      action: 'keep_lease', keepLease: true, reason: 'running',
    });
  });
});
