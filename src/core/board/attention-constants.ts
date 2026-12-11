const MINUTE = 60_000;
/** A12: a writer claim has no pull request and no claim status for this long. */
export const A12_NO_PR_MS = 120 * MINUTE;
/** A22 uses this window for working status and for minimum unchanged observation age of reported-working and unreported probes. */
export const STALLED_WORKING_MS = 5 * MINUTE;
