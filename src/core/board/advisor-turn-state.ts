import { hcStatusClass, type HcStatusClass } from './desk';
import { seatResetTranscriptBytes, type InteractiveResetHost } from './seat-reset';

/**
 * The advisor turn as the read-back `status` (the hc status word) proves it.
 * A boss command goes only to a seat whose turn is over: an allow list, so a
 * missing or new status word never sends. With `blocked` the text and Enter
 * could answer a pending prompt.
 */
const ADVISOR_TURN: Readonly<Record<HcStatusClass, 'over' | 'running' | 'unknown'>> = {
  idle: 'over', done: 'over', working: 'running', blocked: 'running', error: 'unknown', unreported: 'unknown', other: 'unknown',
};

export function advisorTurnState(status: string | null): 'over' | 'running' | 'unknown' {
  return ADVISOR_TURN[hcStatusClass(status)];
}

/** Maximum age of an unclaimed open seat reset request before it stops blocking `advisor-timer` (#3794). */
export const SEAT_RESET_UNCLAIMED_TTL_MS = 20 * 60_000;

export interface AdvisorResetActiveInput {
  readonly requestState: 'open' | 'released' | 'closed';
  readonly host: InteractiveResetHost;
  readonly requestedAtMs: number;
  readonly transcriptBytes: number | null;
  readonly requestTranscriptPath: string | null;
  readonly sessionTranscriptPath: string | null;
  readonly hasLiveClaimLock: boolean;
  readonly nowMs: number;
}

/**
 * Bound `advisor_in_reset` so a stale or below-threshold unclaimed request never stalls `advisor-timer` (#3794, #3814).
 * An open request with no live-session transcript mismatch blocks while a live `claim-<ts>.active` owner holds the
 * reset lock (including on-demand `seats handoff` resets below the bound).
 * An unclaimed open request blocks only when `transcriptBytes >= seatResetTranscriptBytes(host)`,
 * `requestTranscriptPath` is recorded and matches `sessionTranscriptPath` (when present), and
 * `nowMs - requestedAtMs <= SEAT_RESET_UNCLAIMED_TTL_MS` (20 minutes).
 */
export function isAdvisorResetActive(input: AdvisorResetActiveInput): boolean {
  if (input.requestState !== 'open') return false;
  if (
    input.requestTranscriptPath !== null
    && input.sessionTranscriptPath !== null
    && input.sessionTranscriptPath !== input.requestTranscriptPath
  ) {
    return false;
  }
  if (input.hasLiveClaimLock) return true;
  if (input.transcriptBytes === null || !Number.isFinite(input.transcriptBytes) || input.transcriptBytes < seatResetTranscriptBytes(input.host)) {
    return false;
  }
  if (input.requestTranscriptPath === null) return false;
  if (!Number.isFinite(input.requestedAtMs) || input.nowMs - input.requestedAtMs > SEAT_RESET_UNCLAIMED_TTL_MS) {
    return false;
  }
  return true;
}
