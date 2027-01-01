import { expect, test } from 'bun:test';
import { classifyQuotaReading, decodeClaudeQuotaCapture, QUOTA_PROTOCOL, QUOTA_STALE_MS, weeklyRemainingPercent } from '../src/core/board/seats-dispatch/quota';
import { quotaMeterReading } from '../desktop/app/shell/quota-meter-reading';

test('a fresh exhausted week is exact but aged exhausted is an upper bound, until reset', () => {
  const now = Date.parse('2026-12-20T03:15:00.000Z');
  const reset = now + 60 * 60_000;
  function view(observedMs: number, readMs: number) {
    const observedAt = new Date(observedMs).toISOString();
    const reading = decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: {
      seven_day: { used_percentage: 98, resets_at: reset / 1000 },
    } });
    const account = classifyQuotaReading(reading, readMs);
    return { account, meter: quotaMeterReading({ protocol: QUOTA_PROTOCOL, read_at: new Date(readMs).toISOString(), accounts: [account] }, 'claude') };
  }
  const fresh = view(now, now);
  expect(fresh.account.state).toBe('exhausted');
  expect(weeklyRemainingPercent(fresh.account)).toBe(2);
  expect(fresh.meter).toEqual({ left: 2, stale: false, observedAt: new Date(now).toISOString(), state: 'exhausted' });
  expect(view(now - QUOTA_STALE_MS, now).meter?.stale).toBe(false);
  const aged = view(now - 2 * QUOTA_STALE_MS, now);
  expect(aged.account.state).toBe('exhausted');
  expect(weeklyRemainingPercent(aged.account)).toBe(2); // Scheduling behavior unchanged.
  expect(aged.meter).toEqual({ left: 2, stale: true, observedAt: new Date(now - 2 * QUOTA_STALE_MS).toISOString(), state: 'exhausted' });
  const expired = view(now - 2 * QUOTA_STALE_MS, reset);
  expect(expired.account.state).toBe('unknown');
  expect(expired.meter).toBeNull();
});
