import { QUOTA_STALE_MS, weeklyRemainingAtMost, weeklyRemainingPercent, type QuotaAccount, type QuotaReport } from "../../../src/core/board/seats-dispatch/quota";

/** Presentation only. Exhaustion remains an operational stop even when the percentage is old. */
export function quotaMeterReading(report: QuotaReport, id: QuotaAccount) {
  const account = report.accounts.find(row => row.account === id);
  const left = weeklyRemainingAtMost(account);
  if (!account || left === null) return null;
  const aged = account.observed_at !== null && Date.parse(report.read_at) - Date.parse(account.observed_at) > QUOTA_STALE_MS;
  const stale = weeklyRemainingPercent(account) === null || aged;
  // Round an upper bound upward: rounding down can understate its limit.
  return { left: Math.max(0, stale ? Math.ceil(left) : Math.round(left)), stale, observedAt: account.observed_at, state: account.state };
}
