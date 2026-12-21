import type { AutopilotQuotaAuthorityV1 } from '../../../core/board/autopilot';
import { accountExhaustedResetAt, decodeQuotaReport, type QuotaReport } from '../../../core/board/seats-dispatch/quota';
import type { SeatOverridesV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import { effectiveSeatConfig, seatAccount, seatAccountQuotas, seatOnCredits } from '../../../core/board/seats-dispatch/seat-routing';
import type { SeatId, SeatsConfigV1 } from '../../../core/board/seats-settings';

export interface AttentionSeatConfiguration {
  readonly seats: SeatsConfigV1;
  readonly overrides: SeatOverridesV1;
}

export interface AttentionQuotaPorts {
  readonly readQuota: (seats?: AttentionSeatConfiguration) => QuotaReport | Promise<QuotaReport>;
  readonly readSeats: () => AttentionSeatConfiguration;
}

/** `undefined` means the account read cannot confirm whether a quota wait has ended. */
export function seatQuotaResetLookup(
  { seats, overrides }: AttentionSeatConfiguration,
  report: QuotaReport,
  nowMs: number,
): (id: SeatId) => string | null | undefined {
  const quota = seatAccountQuotas(report.accounts, seats.routing);
  return id => {
    const seat = effectiveSeatConfig(id, seats, quota, overrides);
    if (seat === null || seatOnCredits(id, seat, quota)) return null;
    const accountId = seatAccount(seat);
    if (accountId === null) return null;
    const account = report.accounts.find(read => read.account === accountId);
    if (account === undefined || account.windows.length === 0) return undefined;
    if (account.state !== 'exhausted') return null;
    return accountExhaustedResetAt(account, nowMs) ?? undefined;
  };
}

export async function readAutopilotQuotaAuthority(
  readQuota: AttentionQuotaPorts['readQuota'],
): Promise<AutopilotQuotaAuthorityV1> {
  try {
    return { status: 'observed', report: decodeQuotaReport(await readQuota()) };
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Read seats once and pass that snapshot into the quota read so one observation never probes hosts twice (#4031). */
export async function readAutopilotSeatsAndQuota(
  ports: AttentionQuotaPorts,
): Promise<{ readonly seats: AttentionSeatConfiguration | null; readonly quota: AutopilotQuotaAuthorityV1 }> {
  let seats: AttentionSeatConfiguration;
  try {
    seats = ports.readSeats();
  } catch (error) {
    return { seats: null, quota: { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } };
  }
  const quota = await readAutopilotQuotaAuthority(() => ports.readQuota(seats));
  return { seats, quota };
}
