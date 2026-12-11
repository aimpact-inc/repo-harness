import type { HcEventStream, HcStreamItem } from '../../terminal/herdr-core';
import type { HcLabels } from '../../terminal/herdr-labels';

/**
 * Shared constants, error type, wake types and verified watch-host registry for the resident
 * per-repository advisor dispatch-plan timer (#3762, #3794, #3828, #3829).
 */
export class AdvisorTimerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdvisorTimerError';
  }
}

export const ADVISOR_TIMER_START_COMMAND = 'rh board advisor-timer start';
export const ADVISOR_TIMER_LOCK_RELATIVE_PATH = 'repo-harness/advisor-timer.start.lock' as const;
/** Per-repository send lock held across state read, due check, async send and stamp write (distinct from start and state locks). */
export const ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH = 'repo-harness/advisor-timer.send.lock' as const;
/** Bounded local state recheck interval so `rh autopilot start` or a shorter cadence takes effect without a restart. */
export const AUTOPILOT_STATE_REFRESH_MS = 30_000;
/** Short timeout budget for `rh board advisor-timer start` (including detached SessionStart invocations). */
export const ADVISOR_TIMER_START_TIMEOUT_MS = 5_000;
/** Initial reconnect delay after an `hc events` stream closes or errors before falling back to interval polling. */
export const ADVISOR_TIMER_EVENT_RECONNECT_MS = 1_000;
/** Fallback poll interval for detecting created/updated open issues when no `repo-harness.bot-event/v1` issue worker arrives. */
export const ISSUE_CHANGE_POLL_MS = 15 * 60_000;
/** Shared git-common-dir NDJSON spool receiving live `repo-harness.bot-event/v1` issue events (#3833). */
export const ADVISOR_TIMER_EVENTS_RELATIVE_PATH = 'repo-harness/advisor-timer-events.ndjson' as const;
/** Lightweight backup stat interval (ms) alongside `fs.watch` in `createAdvisorTimerEventSpoolSubscriber`. */
export const ADVISOR_TIMER_EVENT_SPOOL_POLL_MS = 1_000;

/** Hosts verified by `advisorTimerTerminalRepository` (`--watch` mode) so `advisorTimerTicker` enables live default readers. */
export const verifiedWatchHosts = new WeakSet<object>();

export type AdvisorTimerEventSubscriber = (labels: HcLabels, onItem: (item: HcStreamItem) => void) => HcEventStream;
export type AdvisorTimerIssueEventSubscription = { close(): void; readonly done?: Promise<void> };
export type AdvisorTimerIssueEventSubscriber = (
  repositoryId: number,
  onEvent: (event: unknown) => void,
) => AdvisorTimerIssueEventSubscription;

export interface AdvisorTimerTickWakeContext {
  readonly issue_changed?: boolean;
  readonly issue_refs?: readonly number[];
  readonly worker_changed?: boolean;
  readonly missed?: boolean;
}
