import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AdvisorTimerHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import {
  ADVISOR_EARLY_TICK_INTERVAL_MS,
  nextAdvisorTickAtMs,
  type AutopilotStateV1,
  type AutopilotTickSkipReason,
} from '../../../core/board/autopilot';
import {
  advanceAutopilotSkipStreak,
  diffOpenIssuesSinceTick,
  formatAutopilotStallNotice,
  isAutopilotStallSkipReason,
  isTimerSelfPostEcho,
  resolveLiveOrchestratorSeat,
  type AutopilotSkipStreakV1,
  type OpenIssueStampV1,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import {
  computeBoardFingerprint,
  type BoardFingerprintInputV1,
} from '../../../core/board/board-snapshot/board-fingerprint';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import { busyRepositoryWorkerCount, isBusySeat } from '../../../core/board/seats-dispatch/desk';
import { activeOpenParents, type BoardParentV1 } from '../../../core/board/board-snapshot/parents';
import { isWorkerSeat, type SeatId } from '../../../core/board/seats-settings';
import {
  BoardSourceError,
  type BoardCommentPageV1,
  type BoardOpenIssueSummaryV1,
} from '../../../core/board/source';
import { sha256Hex } from '../../../core/evidence/sha256';
import { attentionHostPorts } from '../../terminal/herdr-board-ports';
import { HerdrCoreError } from '../../terminal/herdr-core';
import type { AttentionQuotaPorts } from './attention-autopilot';
import { AttentionWatchError, startAttentionWatch } from './attention-watch';
import type { AutopilotStateReadV1 } from '../seats-dispatch/autopilot-store';
import { BoardCollectError } from '../collect-gh';
import { readIssueComments } from '../github-reads';
import type { BoardParentsReadWithRepositoryV1 } from '../board-snapshot/parents';
import { readBoardFingerprintSnapshot, type BoardFingerprintSnapshotV1 } from './advisor-timer-intake';

const CLI_ENTRY = fileURLToPath(new URL('../../../cli/index.ts', import.meta.url));

export interface AdvisorTimerPortsV1 extends AttentionQuotaPorts {
  readonly readState: () => AutopilotStateReadV1;
  readonly recordTick: (now: Date) => AutopilotStateReadV1;
  readonly readParents: () => BoardParentsReadWithRepositoryV1;
  readonly seatTerminals: (repositoryId: string) => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly isAdvisorInReset: (repositoryId: number, nowMs?: number) => boolean;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `readBoardFingerprintSnapshot`. */
  readonly readBoardSnapshot?: (input: {
    readonly repository: string;
    readonly parents: readonly number[];
    readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    readonly parent_details: readonly BoardParentV1[];
  }) => BoardFingerprintSnapshotV1 | Promise<BoardFingerprintSnapshotV1>;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `startAttentionWatch`. */
  readonly reconcileAttentionWatch?: (input: {
    readonly parent: number;
    readonly repository_id: number;
    readonly repo_root: string;
  }) => { readonly address: string; readonly started: boolean };
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `readIssueComments`. */
  readonly readIssueThread?: (repository: string, issue: number) => BoardCommentPageV1;
}

export type AdvisorTimerParentsAuthorityV1 =
  | {
      readonly status: 'observed';
      readonly repository_id: number;
      readonly repository: string;
      readonly parents: readonly number[];
      readonly parent_details: readonly BoardParentV1[];
      readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    }
  | { readonly status: 'unavailable'; readonly reason: string };

export type StampedOpenIssueSummary = BoardOpenIssueSummaryV1 & { readonly body_sha256?: string };

export function readAdvisorParentsAuthority(readParents: AdvisorTimerPortsV1['readParents']): AdvisorTimerParentsAuthorityV1 {
  try {
    const read = readParents();
    return {
      status: 'observed',
      repository_id: read.repository_id,
      repository: read.parents.repository,
      parents: read.parents.parents.map(parent => parent.number),
      parent_details: read.parents.parents,
      open_issues: read.open_issues ?? [],
    };
  } catch (error) {
    return { status: 'unavailable', reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

export function busyWorkerAddresses(terminals: readonly BoardSeatTerminalReadV1[]): Set<string> {
  return new Set(
    terminals
      .filter(terminal => terminal.state === 'live'
        && terminal.labels.seat !== undefined
        && isWorkerSeat(terminal.labels.seat as SeatId)
        && isBusySeat(terminal))
      .map(terminal => terminal.address),
  );
}

export function defaultBoardSnapshot(
  observedParents: Extract<AdvisorTimerParentsAuthorityV1, { readonly status: 'observed' }>,
): BoardFingerprintSnapshotV1 {
  const issueSource = observedParents.open_issues.length > 0
    ? observedParents.open_issues
    : observedParents.parent_details;
  return Object.freeze({
    issues: Object.freeze(issueSource.map(issue => Object.freeze({ number: issue.number, updated_at: issue.updated_at }))),
    pull_requests: Object.freeze([]),
    plans: Object.freeze([]),
    complete: true,
  });
}

export function absorbSnapshotIssueUpdatedAt(
  snapshot: BoardFingerprintInputV1,
  issueNumber: number,
  updatedAt: string,
): { readonly snapshot: BoardFingerprintInputV1; readonly fingerprint: string } | null {
  let changed = false;
  const issues = snapshot.issues.map(entry => {
    if (entry.number !== issueNumber || entry.updated_at === updatedAt) return entry;
    changed = true;
    return Object.freeze({ number: entry.number, updated_at: updatedAt });
  });
  if (!changed) return null;
  const nextSnapshot = Object.freeze({ ...snapshot, issues: Object.freeze(issues) });
  return { snapshot: nextSnapshot, fingerprint: computeBoardFingerprint(nextSnapshot) };
}

export function withBodyDigest(issue: BoardOpenIssueSummaryV1): StampedOpenIssueSummary {
  return issue.body === undefined
    ? issue
    : { ...issue, body_sha256: sha256Hex(issue.body) };
}

export function snapshotStampOf(issue: StampedOpenIssueSummary): OpenIssueStampV1 {
  return {
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    title: issue.title,
    ...(issue.body_sha256 === undefined ? {} : { body_sha256: issue.body_sha256 }),
    ...(issue.labels === undefined ? {} : { labels: issue.labels }),
    sub_issues_total: issue.sub_issues.total,
    sub_issues_completed: issue.sub_issues.completed,
  };
}

export function createLiveWatchReaders(input: {
  readonly repo_root: string;
  readonly ports: AdvisorTimerPortsV1;
  readonly liveWatchHost: boolean;
}) {
  const readIssueThread = input.ports.readIssueThread ?? (input.liveWatchHost
    ? (repository: string, issue: number) => readIssueComments({ repo_root: input.repo_root }, repository, issue)
    : undefined);

  const readBoardSnapshot = input.ports.readBoardSnapshot ?? (input.liveWatchHost
    ? (args: {
      readonly repository: string;
      readonly parents: readonly number[];
      readonly open_issues: readonly BoardOpenIssueSummaryV1[];
      readonly parent_details: readonly BoardParentV1[];
    }) => readBoardFingerprintSnapshot({
      repo_root: input.repo_root,
      repository: args.repository,
      parents: args.parents,
      open_issues: args.open_issues,
      parent_details: args.parent_details,
      readIssueThread,
    })
    : undefined);

  const reconcileAttentionWatch = input.ports.reconcileAttentionWatch ?? (input.liveWatchHost
    ? (args: { readonly parent: number; readonly repository_id: number; readonly repo_root: string }) =>
      startAttentionWatch({
        parent: args.parent,
        repository_id: args.repository_id,
        repo_root: args.repo_root,
        cli: [process.execPath, '--no-env-file', `--config=${devNull}`, CLI_ENTRY],
        host: attentionHostPorts(),
        review: true,
      })
    : undefined);

  return {
    readIssueThread,
    readBoardSnapshot,
    reconcileAttentionWatch,
  };
}

export type LiveWatchReaders = ReturnType<typeof createLiveWatchReaders>;

export function diffRealOpenIssues(input: {
  readonly observedParents: Extract<AdvisorTimerParentsAuthorityV1, { readonly status: 'observed' }>;
  readonly sinceMs: number | null;
  readonly deliveredIssueStamps: Map<number, OpenIssueStampV1>;
  readonly pendingEventIssueRefs: ReadonlySet<number>;
  readonly readIssueThread: LiveWatchReaders['readIssueThread'];
  readonly lastDeliveredAdvisorTerminal: string | null;
  readonly absorbSelfPostEchoIntoFingerprint: (issueNumber: number, updatedAt: string) => void;
}): { readonly new_issues: readonly number[]; readonly changed_issues: readonly number[] } {
  const stampedIssues = input.observedParents.open_issues.map(withBodyDigest);
  const raw = diffOpenIssuesSinceTick(stampedIssues, input.sinceMs, {
    seen: input.deliveredIssueStamps,
    event_issue_refs: input.pendingEventIssueRefs,
  });
  if (input.readIssueThread === undefined || input.sinceMs === null || raw.changed_issues.length === 0) return raw;
  const byNumber = new Map(stampedIssues.map(issue => [issue.number, issue] as const));
  const keptChanged: number[] = [];
  for (const issueNumber of raw.changed_issues) {
    if (input.pendingEventIssueRefs.has(issueNumber)) {
      keptChanged.push(issueNumber);
      continue;
    }
    const issue = byNumber.get(issueNumber);
    if (issue === undefined) {
      keptChanged.push(issueNumber);
      continue;
    }
    try {
      const thread = input.readIssueThread(input.observedParents.repository, issueNumber);
      if (isTimerSelfPostEcho({
        issue,
        prior: input.deliveredIssueStamps.get(issueNumber),
        thread,
        since_ms: input.sinceMs,
        advisor_terminal: input.lastDeliveredAdvisorTerminal,
      })) {
        input.deliveredIssueStamps.set(issueNumber, snapshotStampOf(issue));
        input.absorbSelfPostEchoIntoFingerprint(issueNumber, issue.updated_at);
        continue;
      }
    } catch (error) {
      if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
    }
    keptChanged.push(issueNumber);
  }
  return keptChanged.length === raw.changed_issues.length
    ? raw
    : Object.freeze({ new_issues: raw.new_issues, changed_issues: Object.freeze(keptChanged) });
}

export function reconcileActiveWatchers(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly parents: readonly BoardParentV1[];
  readonly terminalsRead: ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly reconcileAttentionWatch: LiveWatchReaders['reconcileAttentionWatch'];
  readonly onReconciled: () => void;
}): void {
  if (input.reconcileAttentionWatch === undefined) return;
  if (input.terminalsRead.status !== 'observed') return;
  const active = activeOpenParents(input.parents, input.terminalsRead.terminals);
  if (active.length === 0) {
    input.onReconciled();
    return;
  }
  if (resolveLiveOrchestratorSeat(input.terminalsRead.terminals) === null) return;
  input.onReconciled();
  for (const parent of active) {
    try {
      input.reconcileAttentionWatch({
        parent: parent.number,
        repository_id: input.repository_id,
        repo_root: input.repo_root,
      });
    } catch (error) {
      if (!(error instanceof AttentionWatchError || error instanceof HerdrCoreError)) throw error;
      // Reconcile is per-parent; a single watcher failure must not abort the timer loop.
    }
  }
}

export function advanceTickerSkipOutcome(input: {
  readonly repository_id: number;
  readonly host: Pick<AdvisorTimerHostPortsV1, 'send'>;
  readonly skipStreak: AutopilotSkipStreakV1;
  readonly reason: AutopilotTickSkipReason;
  readonly terminal: string | null;
  readonly detail: string;
  readonly terminalsRead?: ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly readTerminals: () => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly noteObservedTerminals: (read: ReturnType<BoardHostPortsV1['seatTerminals']>) => void;
  readonly getLastKnownOrchestratorAddress: () => string | null;
}): AutopilotSkipStreakV1 {
  const advanced = advanceAutopilotSkipStreak(input.skipStreak, input.reason);
  let nextStreak = advanced.streak;
  if (!advanced.should_escalate || !isAutopilotStallSkipReason(input.reason)) return nextStreak;
  let target: string | null;
  if (input.terminalsRead !== undefined) {
    input.noteObservedTerminals(input.terminalsRead);
    target = input.terminalsRead.status === 'observed'
      ? resolveLiveOrchestratorSeat(input.terminalsRead.terminals)?.address ?? null
      : input.getLastKnownOrchestratorAddress();
  } else {
    const read = input.readTerminals();
    input.noteObservedTerminals(read);
    target = read.status === 'observed'
      ? resolveLiveOrchestratorSeat(read.terminals)?.address ?? null
      : input.getLastKnownOrchestratorAddress();
  }
  if (target === null) return nextStreak;
  const notice = formatAutopilotStallNotice({
    repository_id: input.repository_id,
    consecutive_skips: nextStreak.count,
    reason: input.reason,
    terminal: input.terminal,
    detail: input.detail,
  });
  const escalated = input.host.send(target, notice);
  if (escalated.status === 'sent' || escalated.status === 'unknown') {
    nextStreak = Object.freeze({ ...nextStreak, alerted: true });
  }
  return nextStreak;
}

export interface EarlyTickObservationState {
  previousBusy: number | null;
  earlyTickAtMs: number | null;
}

export function observeEarlyTickState(input: {
  readonly state: AutopilotStateV1;
  readonly nowMs: number;
  readonly regularDueAtMs: number;
  readonly isRegularDeferred: boolean;
  readonly lastSentAtMs: number | null;
  readonly terminals: readonly BoardSeatTerminalReadV1[];
  readonly tracked: EarlyTickObservationState;
}): EarlyTickObservationState {
  const { nowMs, regularDueAtMs } = input;
  const { previousBusy } = input.tracked;
  let { earlyTickAtMs } = input.tracked;
  const busy = busyRepositoryWorkerCount(input.terminals);
  if (busy >= input.state.target_parallel_workers) return { previousBusy: busy, earlyTickAtMs: null };
  const earliest = nextAdvisorTickAtMs(input.state, input.lastSentAtMs, ADVISOR_EARLY_TICK_INTERVAL_MS) ?? 0;
  if (earlyTickAtMs !== null && earlyTickAtMs < earliest) earlyTickAtMs = null;
  // Preserve worker drop edges observed during cooldown so the early tick fires once cooldown elapses.
  if (previousBusy !== null && previousBusy > busy) {
    const scheduled = Math.max(nowMs, earliest);
    earlyTickAtMs = earlyTickAtMs === null ? scheduled : Math.min(earlyTickAtMs, scheduled);
  }
  if (earlyTickAtMs !== null && !input.isRegularDeferred && (nowMs >= regularDueAtMs || earlyTickAtMs >= regularDueAtMs)) {
    earlyTickAtMs = null;
  }
  return { previousBusy: busy, earlyTickAtMs };
}
