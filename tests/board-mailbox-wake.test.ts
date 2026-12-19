import { describe, expect, test } from 'bun:test';
import {
  MAILBOX_WAKE_MESSAGE,
  resolveMailboxWakeRoute,
} from '../src/core/board/mailbox-wake';

describe('mailbox wake route', () => {
  test('selects the A0 wake routes and refuses routes without a turn-end signal', () => {
    expect(resolveMailboxWakeRoute({ host: 'codex', native_session_id: 'codex-thread', hc_address: 't1' })).toEqual({
      mode: 'native',
      reason: null,
      transport: 'command',
      argv: ['codex', 'queue', '--thread', 'codex-thread', '--message', MAILBOX_WAKE_MESSAGE],
    });
    expect(resolveMailboxWakeRoute({ host: 'codex', native_session_id: 'codex-thread', hc_address: null })).toEqual({
      mode: 'unavailable',
      reason: 'turn_end_unobservable',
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
});
