import type { AdvisorTimerHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import {
  AUTOPILOT_BUSY_RETRY_MS,
  advisorTickCadenceMinutes,
  autopilotQuotaProblem,
  isAutopilotEnabled,
  lastAdvisorTickAtMs,
  nextAdvisorTickAtMs,
  planAdvisorTimerTick,
  type AdvisorParentsAuthorityV1,
  type AutopilotStateV1,
  type AutopilotTickSkipReason,
} from '../../../core/board/autopilot';
import {
  INITIAL_AUTOPILOT_SKIP_STREAK,
  isAdvisorStallSkipReason,
  resolveLiveOrchestratorSeat,
  type AdvisorTimerWakeKind,
  type AutopilotSkipStreakV1,
  type OpenIssueStampV1,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import {
  computeBoardFingerprint,
  type BoardFingerprintInputV1,
} from '../../../core/board/board-snapshot/board-fingerprint';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from '../../../core/board/board-snapshot/board';
import { busyRepositoryWorkerCount } from '../../../core/board/seats-dispatch/desk';
import type { BoardParentV1 } from '../../../core/board/board-snapshot/parents';
import {
  BoardSourceError,
  type BoardOpenIssueSummaryV1,
} from '../../../core/board/source';
import { resolveGitCommonDirectory } from '../../git/common-directory';
import {
  acquireExclusiveDirectoryLock,
  ExclusiveLockContentionError,
  type ExclusiveDirectoryLockHandle,
} from '../../locking/exclusive-directory-lock';
import {
  checkAdvisorTimerSchedule,
  deliverAutopilotTick,
  readAutopilotSeatsAndQuota,
  readAutopilotTickState,
  seatQuotaResetLookup,
  type AdvisorTimerTickResultV1,
} from './attention-autopilot';
import { BoardCollectError } from '../collect-gh';
import type { BoardFingerprintSnapshotV1 } from './advisor-timer-intake';
import {
  ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH,
  ISSUE_CHANGE_POLL_MS,
  verifiedWatchHosts,
  type AdvisorTimerTickWakeContext,
} from './advisor-timer-shared';
import {
  absorbSnapshotIssueUpdatedAt,
  advanceTickerSkipOutcome,
  busyWorkerAddresses,
  createLiveWatchReaders,
  defaultBoardSnapshot,
  diffRealOpenIssues as diffRealOpenIssuesHelper,
  emitCapacityReadyIfEligible as emitCapacityReadyHelper,
  observeEarlyTickState,
  readAdvisorParentsAuthority,
  readLastDispatchAtMs as readLastDispatchAtMsHelper,
  reconcileActiveWatchers as reconcileActiveWatchersHelper,
  snapshotStampOf,
  withBodyDigest,
  type AdvisorTimerParentsAuthorityV1,
  type AdvisorTimerPortsV1,
  type CapacityReadyDeliveredState,
  type SeatsAndQuotaSnapshot,
} from './advisor-timer-ticker-helpers';

/**
 * Dynamic label-resolved per-repository advisor ticker (#3762, #3794). Holds the per-repository send lock
 * across the state read, due check, parents/quota reads, advisor send and stamp write so two timers
 * for one repository never double-send, and tracks `lastSentAtMs` in memory so a failed stamp write
 * after a confirmed send does not send again in the same interval.
 */
export function advisorTimerTicker(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly host: Pick<AdvisorTimerHostPortsV1, 'send'>;
  readonly ports: AdvisorTimerPortsV1;
}): (
  now: Date,
  wake?: AdvisorTimerWakeKind | null,
  wakeContext?: AdvisorTimerTickWakeContext,
) => Promise<AdvisorTimerTickResultV1> {
  let deferred: { readonly scheduleKey: string; readonly retryAtMs: number; readonly reason: string } | null = null;
  let lastSentAtMs: number | null = null;
  let lastDeliveredAdvisorTerminal: string | null = null;
  let scheduledBaseline: {
    readonly activated_at: string | null;
    readonly snapshot: BoardFingerprintInputV1;
    readonly fingerprint: string;
  } | null = null;
  let offBaseline: {
    readonly delivered: boolean;
    readonly snapshot: BoardFingerprintInputV1 | null;
    readonly fingerprint: string | null;
  } | null = null;
  let lastIssuePollAtMs: number | null = null;
  let offIssuePollAnchorMs: number | null = null;
  let pendingIssueChange = false;
  let offIssueChangeFromPoll = false;
  let pendingSeatWake: 'worker_changed' | null = null;
  const deliveredIssueStamps = new Map<number, OpenIssueStampV1>();
  const pendingEventIssueRefs = new Set<number>();
  let previousBusy: number | null = null;
  let lastObservedOffBusyWorkers: ReadonlySet<string> | null = null;
  let earlyTickAtMs: number | null = null;
  let pendingCapacityPulse = false;
  let capacityReadyDelivered: CapacityReadyDeliveredState | null = null;
  let skipStreak: AutopilotSkipStreakV1 = INITIAL_AUTOPILOT_SKIP_STREAK;
  let lastKnownOrchestratorAddress: string | null = null;
  let reconciledOnStartup = false;
  let commonDir: string | null = null;
  const readTerminals = () => input.ports.seatTerminals(String(input.repository_id));
  const readers = createLiveWatchReaders({
    repo_root: input.repo_root,
    ports: input.ports,
    liveWatchHost: verifiedWatchHosts.has(input.host),
  });
  const { readIssueThread, readBoardSnapshot, reconcileAttentionWatch, readReadyUnits, readReadyStandaloneIssues } = readers;

  const noteObservedTerminals = (terminalsRead: ReturnType<BoardHostPortsV1['seatTerminals']>): void => {
    if (terminalsRead.status === 'observed') {
      lastKnownOrchestratorAddress = resolveLiveOrchestratorSeat(terminalsRead.terminals)?.address ?? null;
      lastObservedOffBusyWorkers = busyWorkerAddresses(terminalsRead.terminals);
    }
  };

  const retryDelayWithCapacityFallback = (baseMs: number, nowMs: number): number => (
    capacityReadyDelivered !== null && capacityReadyDelivered.fallbackDueAtMs > nowMs
      ? Math.min(baseMs, capacityReadyDelivered.fallbackDueAtMs - nowMs)
      : baseMs
  );

  const cancelEarlyTickIfDispatched = (busy: number): boolean => {
    if (capacityReadyDelivered === null) return false;
    const dispatchMs = readLastDispatchAtMsHelper(input.repo_root, input.ports.readLastDispatchAt);
    const dispatchedByBusy = busy > capacityReadyDelivered.busyAtSend;
    const dispatchedByStamp = dispatchMs !== null
      && dispatchMs >= capacityReadyDelivered.atMs
      && dispatchMs !== capacityReadyDelivered.dispatchAtBeforeMs;
    if (!dispatchedByBusy && !dispatchedByStamp) return false;
    earlyTickAtMs = null;
    capacityReadyDelivered = null;
    pendingCapacityPulse = false;
    return true;
  };

  const handleSkipOutcome = (
    reason: AutopilotTickSkipReason,
    terminal: string | null,
    detail: string,
    terminalsRead?: ReturnType<BoardHostPortsV1['seatTerminals']>,
  ): void => {
    skipStreak = advanceTickerSkipOutcome({
      repository_id: input.repository_id,
      host: input.host,
      skipStreak,
      reason,
      terminal,
      detail,
      terminalsRead,
      readTerminals,
      noteObservedTerminals,
      getLastKnownOrchestratorAddress: () => lastKnownOrchestratorAddress,
    });
  };

  const absorbSelfPostEchoIntoFingerprint = (issueNumber: number, updatedAt: string): void => {
    if (scheduledBaseline !== null) {
      const absorbed = absorbSnapshotIssueUpdatedAt(scheduledBaseline.snapshot, issueNumber, updatedAt);
      if (absorbed !== null) scheduledBaseline = { ...scheduledBaseline, ...absorbed };
    }
    if (offBaseline !== null && offBaseline.snapshot !== null && offBaseline.fingerprint !== null) {
      const absorbed = absorbSnapshotIssueUpdatedAt(offBaseline.snapshot, issueNumber, updatedAt);
      if (absorbed !== null) offBaseline = { ...offBaseline, ...absorbed };
    }
  };

  const seedDeliveredIssueStamps = (openIssues: readonly BoardOpenIssueSummaryV1[]): void => {
    deliveredIssueStamps.clear();
    for (const issue of openIssues) {
      deliveredIssueStamps.set(issue.number, snapshotStampOf(withBodyDigest(issue)));
    }
  };

  const recordDeliveredIssueStamps = (openIssues: readonly BoardOpenIssueSummaryV1[]): void => {
    seedDeliveredIssueStamps(openIssues);
    pendingEventIssueRefs.clear();
  };

  const diffRealOpenIssues = (
    observedParents: Extract<AdvisorTimerParentsAuthorityV1, { readonly status: 'observed' }>,
    sinceMs: number | null,
  ) => diffRealOpenIssuesHelper({
    observedParents,
    sinceMs,
    deliveredIssueStamps,
    pendingEventIssueRefs,
    readIssueThread,
    lastDeliveredAdvisorTerminal,
    absorbSelfPostEchoIntoFingerprint,
  });

  const emitCapacityReadyIfEligible = (
    state: AutopilotStateV1,
    terminals: readonly BoardSeatTerminalReadV1[],
    nowMs: number,
    observedParents?: AdvisorTimerParentsAuthorityV1,
    readSeatsAndQuota?: () => Promise<SeatsAndQuotaSnapshot>,
  ): Promise<void> => emitCapacityReadyHelper({
    repository_id: input.repository_id,
    repo_root: input.repo_root,
    host: input.host,
    ports: input.ports,
    readers,
    pendingCapacityPulse,
    state,
    terminals,
    nowMs,
    observedParents,
    readSeatsAndQuota,
    onCapacityFull: () => {
      pendingCapacityPulse = false;
      capacityReadyDelivered = null;
    },
    onClearPulse: () => {
      pendingCapacityPulse = false;
    },
    onSent: (delivered) => {
      pendingCapacityPulse = false;
      capacityReadyDelivered = delivered;
      // Give every delivered capacity-ready notice a full fallback window from delivery (#3828).
      earlyTickAtMs = delivered.fallbackDueAtMs;
    },
  });

  const reconcileActiveWatchers = (
    parents: readonly BoardParentV1[],
    terminalsRead: ReturnType<BoardHostPortsV1['seatTerminals']>,
  ): void => reconcileActiveWatchersHelper({
    repository_id: input.repository_id,
    repo_root: input.repo_root,
    parents,
    terminalsRead,
    reconcileAttentionWatch,
    onReconciled: () => { reconciledOnStartup = true; },
  });

  const observeEarlyTick = (
    state: AutopilotStateV1,
    nowMs: number,
    regularDueAtMs: number,
    isRegularDeferred: boolean,
  ): { readonly earlyDueAtMs: number | null; readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']> } => {
    const tracked = { previousBusy, earlyTickAtMs, capacityReadyDelivered, pendingCapacityPulse };
    const result = observeEarlyTickState({
      state,
      nowMs,
      regularDueAtMs,
      isRegularDeferred,
      lastSentAtMs,
      readTerminals,
      noteObservedTerminals,
      cancelEarlyTickIfDispatched: (busy) => {
        const cancelled = cancelEarlyTickIfDispatched(busy);
        if (cancelled) {
          tracked.earlyTickAtMs = earlyTickAtMs;
          tracked.capacityReadyDelivered = capacityReadyDelivered;
          tracked.pendingCapacityPulse = pendingCapacityPulse;
        }
        return cancelled;
      },
      tracked,
    });
    previousBusy = tracked.previousBusy;
    earlyTickAtMs = tracked.earlyTickAtMs;
    capacityReadyDelivered = tracked.capacityReadyDelivered;
    pendingCapacityPulse = tracked.pendingCapacityPulse;
    return result;
  };

  return async (now, wake = null, wakeContext) => {
    if (commonDir === null) {
      try {
        commonDir = resolveGitCommonDirectory(input.repo_root);
      } catch (error) {
        return {
          outcome: 'error',
          terminal: null,
          reason: 'advisor_timer_lock_failed',
          detail: error instanceof Error ? error.message : String(error),
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
    }
    let lock: ExclusiveDirectoryLockHandle;
    try {
      lock = acquireExclusiveDirectoryLock(commonDir, ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH, {
        waitTimeoutMs: 1,
        reclaimStaleEmptyDirectory: true,
      });
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) {
        handleSkipOutcome('timer_lock_busy', null, error.message);
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'timer_lock_busy',
          detail: error.message,
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
      return {
        outcome: 'error',
        terminal: null,
        reason: 'advisor_timer_lock_failed',
        detail: error instanceof Error ? error.message : String(error),
        next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
      };
    }

    try {
      lock.assertOwned();
      const loaded = readAutopilotTickState(input.ports.readState);
      if (!loaded.ok) return loaded.result;
      const { state } = loaded.read;
      const nowMs = now.getTime();
      if (wake === 'advisor_ready' && deferred !== null && isAdvisorStallSkipReason(deferred.reason)) {
        deferred = null;
      }
      const lastDeliveredMs = lastAdvisorTickAtMs(state, lastSentAtMs);
      const enabled = isAutopilotEnabled(state);
      const activatedAt = state.activated_at ?? null;
      if (!enabled) {
        scheduledBaseline = null;
      } else if (scheduledBaseline !== null && scheduledBaseline.activated_at !== activatedAt) {
        scheduledBaseline = null;
      }
      const incomingIssueWake = wake === 'issue_changed' || wakeContext?.issue_changed === true;
      const incomingWorkerWake = wake === 'worker_changed' || wakeContext?.worker_changed === true;
      const incomingMissedWake = wake === 'missed' || wakeContext?.missed === true;
      if (incomingIssueWake) {
        pendingIssueChange = true;
        offIssueChangeFromPoll = false;
        if (deferred?.reason === 'board_unchanged') deferred = null;
      }
      if (wakeContext?.issue_refs !== undefined) {
        for (const issueNumber of wakeContext.issue_refs) pendingEventIssueRefs.add(issueNumber);
      }
      if (!enabled && incomingWorkerWake) {
        pendingSeatWake = 'worker_changed';
        if (deferred?.reason === 'board_unchanged') deferred = null;
      } else if (enabled) {
        pendingSeatWake = null;
      }
      const regularDueAtMs = nextAdvisorTickAtMs(state, lastSentAtMs);
      let earlyDueAtMs: number | null = null;
      let preReadTerminals: ReturnType<BoardHostPortsV1['seatTerminals']> | null = null;
      let preReadParents: AdvisorTimerParentsAuthorityV1 | null = null;
      let tickSeatsAndQuotaPromise: Promise<SeatsAndQuotaSnapshot> | undefined;
      const readTickSeatsAndQuota = (): Promise<SeatsAndQuotaSnapshot> =>
        (tickSeatsAndQuotaPromise ??= readAutopilotSeatsAndQuota(input.ports));
      let dueAtMs: number;
      let tickKind: 'early' | 'regular';
      let scheduleKey: string;
      let cadenceMs: number | null;
      let regularDeferredUntilMs: number | null = null;
      const eventWakeOnly = !enabled;
      const directSeatWake = incomingWorkerWake || wake === 'advisor_ready' || wake === 'orchestrator_ready';

      if (!enabled) {
        previousBusy = null;
        pendingCapacityPulse = false;
        earlyTickAtMs = null;
        capacityReadyDelivered = null;
        if (!incomingWorkerWake && pendingSeatWake === null && incomingMissedWake) {
          const missedTerminals = readTerminals();
          if (missedTerminals.status === 'observed' && lastObservedOffBusyWorkers !== null) {
            const currentBusy = busyWorkerAddresses(missedTerminals.terminals);
            if ([...lastObservedOffBusyWorkers].some(address => !currentBusy.has(address))) {
              pendingSeatWake = 'worker_changed';
              if (deferred?.reason === 'board_unchanged') deferred = null;
            }
          }
          noteObservedTerminals(missedTerminals);
          preReadTerminals = missedTerminals;
        }
        // Run the 15-minute fallback open-issue poll in OFF mode when idle (#3828 R1 P1 off-lost-event-wakes).
        if (!pendingIssueChange && pendingSeatWake === null && !directSeatWake) {
          const pollAnchorMs = lastIssuePollAtMs;
          if (pollAnchorMs === null || nowMs >= pollAnchorMs + ISSUE_CHANGE_POLL_MS) {
            const polledParents = readAdvisorParentsAuthority(input.ports.readParents);
            if (polledParents.status === 'observed') {
              if (polledParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${polledParents.repository_id} (${polledParents.repository})`,
                  next_due_ms: null,
                };
              }
              preReadParents = polledParents;
              lastIssuePollAtMs = nowMs;
              const diffSinceMs = lastDeliveredMs ?? offIssuePollAnchorMs;
              if (diffSinceMs === null) {
                offIssuePollAnchorMs = nowMs;
                seedDeliveredIssueStamps(polledParents.open_issues);
              } else {
                const polledDiff = diffRealOpenIssues(polledParents, diffSinceMs);
                if (polledDiff.new_issues.length > 0 || polledDiff.changed_issues.length > 0) {
                  pendingIssueChange = true;
                  offIssueChangeFromPoll = true;
                  if (deferred?.reason === 'board_unchanged') deferred = null;
                }
              }
            } else {
              lastIssuePollAtMs = nowMs;
            }
          }
        }
        if (!pendingIssueChange && pendingSeatWake === null && !directSeatWake) {
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupParents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
            if (startupParents.status === 'observed') {
              if (startupParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${startupParents.repository_id} (${startupParents.repository})`,
                  next_due_ms: null,
                };
              }
              const startupTerminals = preReadTerminals ?? readTerminals();
              noteObservedTerminals(startupTerminals);
              reconcileActiveWatchers(startupParents.parent_details, startupTerminals);
            }
          }
          deferred = null;
          skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'autopilot_off',
            detail: 'auto-pilot is off; scheduled plan ticks are disabled',
            next_due_ms: null,
          };
        }
        dueAtMs = nowMs;
        tickKind = 'early';
        const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
        if (!schedule.ready) {
          if (schedule.clearDeferred) deferred = null;
          return schedule.result;
        }
        scheduleKey = schedule.scheduleKey;
        cadenceMs = schedule.cadenceMs;
        deferred = null;
      } else {
        const scheduledDueAtMs = regularDueAtMs!;
        const cadenceMsForKey = advisorTickCadenceMinutes(state)! * 60_000;
        const regularScheduleKey = `regular:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
        const earlyScheduleKey = `early:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
        const isRegularDeferred = deferred !== null && deferred.scheduleKey === regularScheduleKey && nowMs < deferred.retryAtMs;
        const isBoardUnchangedDeferred = isRegularDeferred && deferred!.reason === 'board_unchanged';
        const isEarlyDeferredNow = deferred !== null && deferred.scheduleKey === earlyScheduleKey && nowMs < deferred.retryAtMs;
        regularDeferredUntilMs = isRegularDeferred ? deferred!.retryAtMs : null;

        const earlyFallbackPending = capacityReadyDelivered !== null && nowMs >= capacityReadyDelivered.fallbackDueAtMs;
        const shouldObserveBeforeParents = nowMs < scheduledDueAtMs
          || earlyFallbackPending
          || (
            isRegularDeferred
            && (readReadyUnits !== undefined || readReadyStandaloneIssues !== undefined || capacityReadyDelivered !== null || earlyTickAtMs !== null)
          );
        if (shouldObserveBeforeParents) {
          const observed = observeEarlyTick(state, nowMs, scheduledDueAtMs, isRegularDeferred);
          preReadTerminals = observed.terminals;
          if (
            observed.terminals.status === 'observed'
            && (nowMs < scheduledDueAtMs || isRegularDeferred || pendingIssueChange || isEarlyDeferredNow)
          ) {
            await emitCapacityReadyIfEligible(state, observed.terminals.terminals, nowMs, undefined, readTickSeatsAndQuota);
          }
          earlyDueAtMs = earlyTickAtMs;
        } else if (capacityReadyDelivered === null) {
          earlyTickAtMs = null;
        } else {
          earlyDueAtMs = earlyTickAtMs;
        }

        const earlyFallbackDueNow = capacityReadyDelivered !== null && earlyDueAtMs !== null && nowMs >= earlyDueAtMs;
        if (earlyFallbackDueNow) {
          dueAtMs = earlyDueAtMs!;
          tickKind = 'early';
        } else if (isEarlyDeferredNow && (pendingIssueChange || nowMs < scheduledDueAtMs || isBoardUnchangedDeferred)) {
          dueAtMs = earlyDueAtMs ?? scheduledDueAtMs;
          tickKind = 'early';
        } else if (isBoardUnchangedDeferred && earlyDueAtMs !== null) {
          dueAtMs = earlyDueAtMs;
          tickKind = 'early';
        } else if (earlyDueAtMs !== null && nowMs < scheduledDueAtMs) {
          dueAtMs = earlyDueAtMs;
          tickKind = 'early';
        } else {
          dueAtMs = scheduledDueAtMs;
          tickKind = 'regular';
        }
        if (isRegularDeferred && !isBoardUnchangedDeferred && pendingIssueChange && nowMs < scheduledDueAtMs) {
          tickKind = 'early';
        }

        const activeDeferral = deferred !== null
          && deferred.scheduleKey === (tickKind === 'early' ? earlyScheduleKey : regularScheduleKey)
          && nowMs < deferred.retryAtMs;
        if ((!activeDeferral || isBoardUnchangedDeferred) && lastDeliveredMs !== null && (nowMs < dueAtMs || isBoardUnchangedDeferred)) {
          const pollAnchorMs = lastIssuePollAtMs ?? lastDeliveredMs;
          if (pendingIssueChange || nowMs >= pollAnchorMs + ISSUE_CHANGE_POLL_MS) {
            preReadParents = readAdvisorParentsAuthority(input.ports.readParents);
            lastIssuePollAtMs = nowMs;
            if (preReadParents.status === 'observed') {
              if (preReadParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${preReadParents.repository_id} (${preReadParents.repository})`,
                  next_due_ms: null,
                };
              }
              const issueDiff = diffRealOpenIssues(preReadParents, lastDeliveredMs);
              if (issueDiff.new_issues.length > 0 || issueDiff.changed_issues.length > 0) {
                pendingIssueChange = true;
                if (isBoardUnchangedDeferred) deferred = null;
                dueAtMs = nowMs;
                tickKind = 'early';
              } else {
                pendingIssueChange = false;
              }
            } else if (pendingIssueChange) {
              if (isBoardUnchangedDeferred) deferred = null;
              dueAtMs = nowMs;
              tickKind = 'early';
            }
          }
        }
        const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
        if (!schedule.ready) {
          if (schedule.clearDeferred && (deferred === null || deferred.scheduleKey.startsWith(`${tickKind}:`))) {
            deferred = null;
          }
          // Reconcile active attention-watch processes on startup even if the first cycle is not due.
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupParents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
            if (startupParents.status === 'observed') {
              if (startupParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${startupParents.repository_id} (${startupParents.repository})`,
                  next_due_ms: null,
                };
              }
              const startupTerminals = preReadTerminals ?? readTerminals();
              noteObservedTerminals(startupTerminals);
              reconcileActiveWatchers(startupParents.parent_details, startupTerminals);
            }
          }
          if (schedule.result.next_due_ms !== null) {
            let nextDueMs = retryDelayWithCapacityFallback(schedule.result.next_due_ms, nowMs);
            if ((deferred === null || deferred.reason === 'board_unchanged') && lastDeliveredMs !== null) {
              const nextIssuePollMs = Math.max(1, (lastIssuePollAtMs ?? lastDeliveredMs) + ISSUE_CHANGE_POLL_MS - nowMs);
              if (nextIssuePollMs < nextDueMs) nextDueMs = nextIssuePollMs;
            }
            if (nextDueMs !== schedule.result.next_due_ms) {
              return { ...schedule.result, next_due_ms: nextDueMs };
            }
          }
          return schedule.result;
        }
        scheduleKey = schedule.scheduleKey;
        cadenceMs = schedule.cadenceMs;
        deferred = null;
      }

      const retryLimitMs = tickKind === 'early' && regularDueAtMs !== null && regularDueAtMs > nowMs
        ? regularDueAtMs - nowMs
        : Infinity;
      const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs ?? AUTOPILOT_BUSY_RETRY_MS, retryLimitMs);

      const parents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
      if (parents.status === 'unavailable') {
        handleSkipOutcome('board_unavailable', null, parents.reason);
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: 'board_unavailable' };
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'board_unavailable',
          detail: parents.reason,
          next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
        };
      }
      if (parents.repository_id !== input.repository_id) {
        return {
          outcome: 'error',
          terminal: null,
          reason: 'repository_mismatch',
          detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${parents.repository_id} (${parents.repository})`,
          next_due_ms: null,
        };
      }
      lastIssuePollAtMs = nowMs;
      const issueDiffSinceMs = lastDeliveredMs ?? offIssuePollAnchorMs;
      const issueDiff = issueDiffSinceMs !== null
        ? diffRealOpenIssues(parents, issueDiffSinceMs)
        : pendingEventIssueRefs.size > 0
          ? (() => {
              const openSet = new Set(parents.open_issues.map(issue => issue.number));
              const refs = [...pendingEventIssueRefs]
                .filter(num => openSet.size === 0 || openSet.has(num))
                .sort((left, right) => left - right);
              return Object.freeze({ new_issues: Object.freeze([] as number[]), changed_issues: Object.freeze(refs) });
            })()
          : Object.freeze({ new_issues: Object.freeze([] as number[]), changed_issues: Object.freeze([] as number[]) });
      const hasPendingWorkerWake = incomingWorkerWake || pendingSeatWake !== null;
      if (
        eventWakeOnly
        && !directSeatWake
        && !hasPendingWorkerWake
        && (lastDeliveredMs !== null || offIssueChangeFromPoll)
        && issueDiff.new_issues.length === 0
        && issueDiff.changed_issues.length === 0
      ) {
        pendingIssueChange = false;
        offIssueChangeFromPoll = false;
        pendingEventIssueRefs.clear();
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'autopilot_off',
          detail: 'auto-pilot is off; no open issue change remained',
          next_due_ms: null,
        };
      }
      const parentsAuthority: AdvisorParentsAuthorityV1 = {
        status: 'observed',
        repository: parents.repository,
        parents: parents.parents,
        ...(issueDiff.new_issues.length > 0 ? { new_issues: issueDiff.new_issues } : {}),
        ...(issueDiff.changed_issues.length > 0 ? { changed_issues: issueDiff.changed_issues } : {}),
      };

      let boardSnapshot: BoardFingerprintSnapshotV1;
      try {
        boardSnapshot = readBoardSnapshot !== undefined
          ? await readBoardSnapshot({
              repository: parents.repository,
              parents: parents.parents,
              open_issues: parents.open_issues,
              parent_details: parents.parent_details,
            })
          : defaultBoardSnapshot(parents);
      } catch (error) {
        if (error instanceof BoardCollectError || error instanceof BoardSourceError) {
          const reason = error.message.slice(0, 300);
          handleSkipOutcome('board_unavailable', null, reason);
          deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: 'board_unavailable' };
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'board_unavailable',
            detail: reason,
            next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
          };
        }
        throw error;
      }
      const currentFingerprint = boardSnapshot.complete === false ? null : computeBoardFingerprint(boardSnapshot);
      if (enabled) {
        const isUnchangedScheduledTick = tickKind === 'regular' && !pendingIssueChange;
        if (
          isUnchangedScheduledTick
          && currentFingerprint !== null
          && scheduledBaseline !== null
          && currentFingerprint === scheduledBaseline.fingerprint
        ) {
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupTerminals = preReadTerminals ?? readTerminals();
            noteObservedTerminals(startupTerminals);
            reconcileActiveWatchers(parents.parent_details, startupTerminals);
          }
          if (
            preReadTerminals === null
            && regularDueAtMs !== null
            && (readReadyUnits !== undefined || readReadyStandaloneIssues !== undefined)
          ) {
            preReadTerminals = observeEarlyTick(state, nowMs, regularDueAtMs, true).terminals;
          }
          if (pendingCapacityPulse && preReadTerminals?.status === 'observed') {
            await emitCapacityReadyIfEligible(state, preReadTerminals.terminals, nowMs, parents, readTickSeatsAndQuota);
          }
          handleSkipOutcome('board_unchanged', null, 'board fingerprint matches last delivered tick');
          const unchangedBaseMs = cadenceMs ?? AUTOPILOT_BUSY_RETRY_MS;
          deferred = { scheduleKey, retryAtMs: nowMs + unchangedBaseMs, reason: 'board_unchanged' };
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'board_unchanged',
            detail: 'board fingerprint matches last delivered tick',
            next_due_ms: retryDelayWithCapacityFallback(unchangedBaseMs, nowMs),
          };
        }
      } else {
        const hasOffTrigger = pendingIssueChange || hasPendingWorkerWake;
        if (!hasOffTrigger) {
          // Bare advisor_ready / orchestrator_ready wakes in OFF mode require a proven board delta (#3828 R1 P1 off-ready-echo-loop).
          const hasIssueDelta = issueDiff.new_issues.length > 0 || issueDiff.changed_issues.length > 0;
          const hasFingerprintDelta = currentFingerprint !== null
            && offBaseline !== null
            && offBaseline.fingerprint !== null
            && currentFingerprint !== offBaseline.fingerprint;
          if (!hasIssueDelta && !hasFingerprintDelta) {
            const matchesOffFingerprint = currentFingerprint !== null
              && offBaseline !== null
              && offBaseline.fingerprint !== null
              && currentFingerprint === offBaseline.fingerprint;
            if (matchesOffFingerprint) {
              if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
                const startupTerminals = preReadTerminals ?? readTerminals();
                noteObservedTerminals(startupTerminals);
                reconcileActiveWatchers(parents.parent_details, startupTerminals);
              }
              handleSkipOutcome('board_unchanged', null, 'board fingerprint matches last delivered tick');
              return {
                outcome: 'skipped',
                terminal: null,
                reason: 'board_unchanged',
                detail: 'board fingerprint matches last delivered tick',
                next_due_ms: null,
              };
            }
            skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
            return {
              outcome: 'skipped',
              terminal: null,
              reason: 'autopilot_off',
              detail: 'auto-pilot is off; ready wake had no proven board change',
              next_due_ms: null,
            };
          }
        }
      }

      const { seats: resolvedSeats, quota } = await readTickSeatsAndQuota();
      const advisorResetAt = quota.status === 'observed' && resolvedSeats !== null
        ? seatQuotaResetLookup(resolvedSeats, quota.report, nowMs)('advisor') ?? null
        : null;
      const quotaIssue = autopilotQuotaProblem(quota);
      if (quotaIssue !== null && advisorResetAt === null) {
        const reconcileTerminals = reconcileAttentionWatch !== undefined ? readTerminals() : undefined;
        if (reconcileTerminals !== undefined) {
          noteObservedTerminals(reconcileTerminals);
          reconcileActiveWatchers(parents.parent_details, reconcileTerminals);
        }
        handleSkipOutcome(quotaIssue.reason, null, quotaIssue.detail, reconcileTerminals);
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: quotaIssue.reason };
        return {
          outcome: 'skipped',
          terminal: null,
          reason: quotaIssue.reason,
          detail: quotaIssue.detail,
          next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
        };
      }

      const terminals = readTerminals();
      noteObservedTerminals(terminals);
      reconcileActiveWatchers(parents.parent_details, terminals);
      if (enabled && terminals.status === 'observed') {
        const busy = busyRepositoryWorkerCount(terminals.terminals);
        const dropped = previousBusy !== null && previousBusy > busy;
        previousBusy = busy;
        if (busy >= state.target_parallel_workers) {
          pendingCapacityPulse = false;
          capacityReadyDelivered = null;
        } else {
          cancelEarlyTickIfDispatched(busy);
          if (dropped) pendingCapacityPulse = true;
        }
        await emitCapacityReadyIfEligible(state, terminals.terminals, nowMs, parents, readTickSeatsAndQuota);
        if (
          tickKind === 'early'
          && !pendingIssueChange
          && (busy >= state.target_parallel_workers || earlyTickAtMs === null || earlyTickAtMs > nowMs)
        ) {
          if (busy >= state.target_parallel_workers) earlyTickAtMs = null;
          const nextDueTarget = earlyTickAtMs ?? regularDeferredUntilMs ?? regularDueAtMs!;
          if (nextDueTarget > nowMs) {
            return {
              outcome: 'skipped',
              terminal: null,
              reason: 'not_due',
              detail: null,
              next_due_ms: retryDelayWithCapacityFallback(nextDueTarget - nowMs, nowMs),
            };
          }
        }
      }
      const plan = planAdvisorTimerTick({
        state,
        repository_id: input.repository_id,
        now,
        parents: parentsAuthority,
        quota,
        terminals,
        advisor_in_reset: input.ports.isAdvisorInReset(input.repository_id, nowMs),
        advisor_quota_resets_at: advisorResetAt,
        due_at_ms: dueAtMs,
        event_wake: eventWakeOnly,
      });
      if (plan.action === 'skip') {
        handleSkipOutcome(plan.reason, plan.terminal, plan.detail, terminals);
        const retryMs = Math.min(plan.next_due_ms ?? deferMs, retryLimitMs);
        deferred = { scheduleKey, retryAtMs: nowMs + retryMs, reason: plan.reason };
        return {
          outcome: 'skipped',
          terminal: plan.terminal,
          reason: plan.reason,
          detail: plan.detail,
          next_due_ms: retryDelayWithCapacityFallback(retryMs, nowMs),
        };
      }
      skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
      lock.assertOwned();
      const delivered = deliverAutopilotTick(input.host, input.ports.recordTick, plan, now, deferMs, () => {
        lastSentAtMs = nowMs;
        lastDeliveredAdvisorTerminal = plan.terminal;
        lastIssuePollAtMs = nowMs;
        pendingIssueChange = false;
        offIssueChangeFromPoll = false;
        pendingSeatWake = null;
        earlyTickAtMs = null;
        capacityReadyDelivered = null;
        recordDeliveredIssueStamps(parents.open_issues);
      });
      if (delivered.outcome === 'sent') {
        if (enabled) {
          scheduledBaseline = currentFingerprint === null
            ? null
            : { activated_at: activatedAt, snapshot: boardSnapshot, fingerprint: currentFingerprint };
        } else {
          offBaseline = {
            delivered: true,
            snapshot: currentFingerprint === null ? null : boardSnapshot,
            fingerprint: currentFingerprint,
          };
        }
      }
      if (delivered.outcome === 'send_failed') {
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: delivered.reason ?? 'send_failed' };
        return { ...delivered, next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs) };
      }
      return delivered;
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) {
        handleSkipOutcome('timer_lock_busy', null, error.message);
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'timer_lock_busy',
          detail: error.message,
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
      throw error;
    } finally {
      lock.release();
    }
  };
}
