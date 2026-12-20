import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { attentionSentSlot, deliveryTiming, liveSeatTerminals, type AttentionDeliveryV1, type AttentionSentEntryV1, type planAttentionDeliveries } from '../../../core/board/attention-inbox/attention-delivery';
import type { BoardV1 } from '../../../core/board/board-contract';
import {
  HerdrCoreError,
  hcEvents,
  type HcEventStream,
  type HcStreamItem,
} from '../../terminal/herdr-core';
import { RH_LABEL, type HcLabels } from '../../terminal/herdr-labels';
import type { AttentionEngineNoticeV1 } from './attention-engine';
import type { AttentionLogRecordV1, AttentionSendOutcome, AttentionWindowInput, ReviewCollectLine } from './attention-watch';
import type { ReviewObserver } from '../acceptance-gate/review';

export type AttentionEventSubscriber = (labels: HcLabels, onItem: (item: HcStreamItem) => void) => HcEventStream;

export function appendAttentionLog(path: string, record: AttentionLogRecordV1): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function reviewCollectMessage(line: ReviewCollectLine): string {
  switch (line.kind) {
    case 'published': return 'PASS published; run rh board merge';
    case 'fail_held': return `FAIL held on ${line.terminal}: ${line.blocking} blocking; challenge once or run rh review collect`;
    case 'seat_stuck': return `entered ${line.status} on ${line.terminal}; inspect pane and recover or release`;
    case 'refused': return `refused: ${line.error}`;
  }
}

export function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener('abort', done, { once: true });
  });
}

const SEAT_WAKE_EVENTS: ReadonlySet<string> = new Set(['status', 'turn', 'exited', 'finished', 'removed']);

function isTrackedSeatLabel(labels: unknown): { readonly service: boolean; readonly hasSeat: boolean } {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    return { service: false, hasSeat: false };
  }
  const record = labels as Record<string, unknown>;
  const seat = record[RH_LABEL.seat];
  return {
    service: record[RH_LABEL.service] !== undefined,
    hasSeat: typeof seat === 'string' && seat.length > 0,
  };
}

export type AttentionWaitWakeReason = 'event' | 'check' | 'deadline' | 'aborted';
export type AttentionWindowTick = () => 'check' | void | Promise<'check' | void>;

export interface SleepUntilHcEventOptions {
  readonly repositoryId: number;
  readonly end: number;
  readonly now: () => Date;
  readonly reviewIntervalMs?: number;
  readonly tick?: AttentionWindowTick;
  readonly subscribeEvents?: AttentionEventSubscriber;
  readonly signal?: AbortSignal;
}

/**
 * Wait until either a seat status/lifecycle transition arrives on `hcEvents({ 'repo-harness.repository': String(repositoryId) })`
 * or the polling deadline `end` elapses. Seat transitions and a `'check'` from `tick` refresh the board without flushing
 * deferred `window_end` deliveries. If the event stream cannot start or closes early, the deadline and tick still run.
 */
export function sleepUntilHcEventOrDeadline(options: SleepUntilHcEventOptions): Promise<AttentionWaitWakeReason> {
  const { repositoryId, end, now, reviewIntervalMs, tick, signal } = options;
  if (signal?.aborted) return Promise.resolve('aborted');
  const remainingInitial = end - now().getTime();
  if (remainingInitial <= 0) return Promise.resolve('deadline');

  const subscribe = options.subscribeEvents ?? ((labels, onItem) => hcEvents(labels, onItem));
  return new Promise<AttentionWaitWakeReason>((resolve, reject) => {
    let settled = false;
    let stream: HcEventStream | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let tickTimer: ReturnType<typeof setTimeout> | null = null;
    let activeTick: Promise<'check' | void> | undefined;
    let snapshotSeq = -1;
    const seatTerminals = new Set<string>();

    const finish = (reason: AttentionWaitWakeReason): void => {
      if (settled) return;
      cleanup();
      // A wake can race a locked publication. Drain it before another window starts or the slot owner closes.
      // The wake already settled this window, so a late tick rejection keeps its reason.
      const drained = (): AttentionWaitWakeReason => signal?.aborted ? 'aborted' : reason;
      resolve(activeTick === undefined ? reason : activeTick.then(drained, drained));
    };

    const onAbort = (): void => finish('aborted');
    const onDeadline = (): void => finish('deadline');

    const cleanup = (): void => {
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (tickTimer !== null) {
        clearTimeout(tickTimer);
        tickTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      const active = stream;
      stream = null;
      active?.close();
    };

    const scheduleTick = (): void => {
      if (settled || tick === undefined || reviewIntervalMs === undefined || reviewIntervalMs <= 0) return;
      const remaining = end - now().getTime();
      if (remaining <= reviewIntervalMs) return;
      tickTimer = setTimeout(async () => {
        tickTimer = null;
        if (settled || now().getTime() >= end) return;
        try {
          activeTick = Promise.resolve().then(tick);
          const wake = await activeTick;
          activeTick = undefined;
          if (wake === 'check') finish(wake);
          else scheduleTick();
        } catch (error) {
          if (!settled) {
            cleanup();
            reject(error);
          }
        }
      }, reviewIntervalMs);
    };

    const handleItem = (item: HcStreamItem): void => {
      if (settled) return;
      if (item.type === 'snapshot') {
        snapshotSeq = item.seq;
        seatTerminals.clear();
        for (const terminal of item.terminals) {
          if (terminal.labels[RH_LABEL.service] === undefined && terminal.labels[RH_LABEL.seat] !== undefined) {
            seatTerminals.add(terminal.address);
          }
        }
        return;
      }
      if (item.type === 'missed') {
        snapshotSeq = item.seq;
        finish('event');
        return;
      }
      if (item.seq <= snapshotSeq) return;
      const { terminal: address, event, data } = item;
      if (event === 'created' || event === 'labels') {
        const rawLabels = event === 'created'
          ? data?.labels
          : data?.labels ?? (typeof data?.record === 'object' && data.record !== null
            ? (data.record as Record<string, unknown>).labels
            : undefined);
        const { service, hasSeat } = isTrackedSeatLabel(rawLabels);
        if (service || !hasSeat) seatTerminals.delete(address);
        else seatTerminals.add(address);
        return;
      }
      const tracked = seatTerminals.has(address);
      if (event === 'removed') seatTerminals.delete(address);
      if (tracked && SEAT_WAKE_EVENTS.has(event)) finish('event');
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    deadlineTimer = setTimeout(onDeadline, Math.max(1, remainingInitial));
    scheduleTick();

    try {
      const active = subscribe({ [RH_LABEL.repository]: String(repositoryId) }, handleItem);
      const onEnd = (): void => {
        if (stream === active) stream = null;
      };
      active.done.then(onEnd, onEnd);
      if (settled) active.close();
      else stream = active;
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) {
        cleanup();
        reject(error);
        return;
      }
      // Fall back to the deadline timer when hc is temporarily unreachable.
    }
  });
}

export async function sleepThroughWindow(
  end: number,
  now: () => Date,
  sleep: (ms: number) => Promise<void>,
  reviewIntervalMs: number,
  tick?: AttentionWindowTick,
  signal?: AbortSignal,
): Promise<'check' | 'deadline'> {
  if (tick === undefined) {
    await sleep(Math.max(0, end - now().getTime()));
    return 'deadline';
  }
  for (let current = now().getTime(); current < end; current = now().getTime()) {
    await sleep(Math.min(reviewIntervalMs, end - current));
    if (signal?.aborted) break;
    const after = now().getTime();
    if (after <= current) break;
    if (after < end && await tick() === 'check') return 'check';
  }
  return 'deadline';
}

export function waitForAttentionWindow(input: {
  readonly repositoryId: number | null;
  readonly end: number;
  readonly now: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly subscribeEvents?: AttentionEventSubscriber;
  readonly signal?: AbortSignal;
  readonly reviewIntervalMs: number;
  readonly tick?: AttentionWindowTick;
}): Promise<AttentionWaitWakeReason> {
  if (input.signal?.aborted) return Promise.resolve('aborted');
  if (input.repositoryId !== null && (input.subscribeEvents !== undefined || input.sleep === undefined)) {
    return sleepUntilHcEventOrDeadline({
      repositoryId: input.repositoryId,
      end: input.end,
      now: input.now,
      reviewIntervalMs: input.reviewIntervalMs,
      tick: input.tick,
      subscribeEvents: input.subscribeEvents,
      signal: input.signal,
    });
  }
  return sleepThroughWindow(input.end, input.now, input.sleep ?? sleepFor, input.reviewIntervalMs, input.tick, input.signal)
    .then(wake => (input.signal?.aborted ? 'aborted' : wake));
}

export async function notifyReviewReceipts(input: AttentionWindowInput, tick: ReturnType<NonNullable<AttentionWindowInput['review_collect']>>, log: (record: Record<string, unknown>) => void): Promise<void> {
  for await (const line of tick.lines) {
    log({ kind: 'review_collect', line });
    if (input.signal?.aborted) return;
    const text = `[rh-attention] #${input.parent} P1 review: PR #${line.pr} ${line.seat} ${reviewCollectMessage(line)}`;
    for (const terminal of tick.orchestrators) {
      const result = input.host.send(terminal, text, 'orchestrator');
      log({ kind: 'send', route: 'orchestrator', terminal, rules: ['review'],
        outcome: result.status === 'sent' ? 'sent' : 'send_failed', detail: result.status === 'sent' ? null : result.detail });
    }
  }
}

export interface ReviewWindowNoticeV1 {
  readonly outcome: 'started' | 'refused';
  readonly text: string;
}

/**
 * One review pass: one log line and one message line per start or refusal. A
 * refused run (the lock, `gh`, an unknown launch) is a line too, so it never
 * ends the watcher; the marker of a started seat keeps the next window from a
 * second start for the same head.
 */
export async function reviewWindow(review: (observe: ReviewObserver) => Promise<unknown>, log: (record: Record<string, unknown>) => void): Promise<ReviewWindowNoticeV1[]> {
  const notices: ReviewWindowNoticeV1[] = [];
  const note = (pr: number | null, seat: string | null, outcome: 'started' | 'refused', detail: string | null) => {
    log({ kind: 'review', pr, seat, outcome, detail });
    notices.push({
      outcome,
      text: pr === null ? `refused: ${detail}` : `PR #${pr} ${outcome}${seat === null ? '' : ` on ${seat}`}${detail === null ? '' : `: ${detail}`}`,
    });
  };
  try {
    // Each event is noted as it happens: a later throw keeps every start that completed before it.
    await review(event => event.kind === 'started' ? note(event.pr, event.seat, 'started', event.marker_url) : note(event.pr, null, 'refused', event.reason));
  } catch (error) {
    note(null, null, 'refused', error instanceof Error ? error.message : String(error));
  }
  return notices;
}

export interface DeliverAttentionWindowResult {
  readonly wake_reason: AttentionWaitWakeReason;
  readonly deferred_pending: boolean;
  /** Unsent review notices carried per destination orchestrator terminal after an early wake. */
  readonly pending_review_by_terminal: ReadonlyMap<string, readonly ReviewWindowNoticeV1[]>;
  /** Engine pointer notices still undelivered to any live orchestrator terminal. */
  readonly pending_engine_notices: readonly AttentionEngineNoticeV1[];
  /** Refusal notice texts attempted per destination orchestrator terminal before an early wake. */
  readonly attempted_refusals_by_terminal: ReadonlyMap<string, readonly string[]>;
}

const ENGINE_NOTICE_PRIORITIES: readonly AttentionEngineNoticeV1['priority'][] = ['P0', 'P1', 'P3'];

export async function deliverAttentionWindow(input: {
  readonly parent: number;
  readonly repositoryId: number | null;
  readonly host: AttentionWindowInput['host'];
  readonly board: BoardV1;
  readonly plan: ReturnType<typeof planAttentionDeliveries>;
  readonly next: Map<string, ReadonlyMap<string, AttentionSentEntryV1>>;
  readonly now: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly subscribeEvents?: AttentionEventSubscriber;
  readonly signal?: AbortSignal;
  readonly end: number;
  readonly reviewNoticesByTerminal: ReadonlyMap<string, readonly ReviewWindowNoticeV1[]>;
  readonly engineNotices?: readonly AttentionEngineNoticeV1[];
  readonly tick?: AttentionWindowTick;
  readonly reviewIntervalMs: number;
  readonly log: (record: Record<string, unknown>) => void;
}): Promise<DeliverAttentionWindowResult> {
  const { repositoryId, board, plan, next, now, sleep, subscribeEvents, signal, end, reviewNoticesByTerminal, engineNotices, tick, reviewIntervalMs, log } = input;
  for (const skip of plan.skipped) log({ kind: 'skip', route: skip.route, reason: skip.reason });
  const record = (delivery: AttentionDeliveryV1, outcome: AttentionSendOutcome, detail: string | null = null) =>
    log({ kind: 'send', route: delivery.route, terminal: delivery.terminal, rules: delivery.rules, outcome, detail });
  // A failed host call is one failed send: the log keeps the host's message, and the other seats still get theirs.
  const attemptedReviewTerminals = new Set<string>();
  const deliveredEnginePriorities = new Set<AttentionEngineNoticeV1['priority']>();
  const engineDeliveryPriority = new Map<AttentionDeliveryV1, AttentionEngineNoticeV1['priority']>();
  const isReviewDelivery = (delivery: AttentionDeliveryV1): boolean => delivery.keys.length === 0 && delivery.rules.includes('review');
  const markAttempted = (delivery: AttentionDeliveryV1): void => {
    if (isReviewDelivery(delivery)) attemptedReviewTerminals.add(delivery.terminal);
  };
  const send = (delivery: AttentionDeliveryV1) => {
    markAttempted(delivery);
    const sent = input.host.send(delivery.terminal, delivery.text, delivery.route);
    if (sent.status === 'sent') {
      record(delivery, 'sent');
      const enginePriority = engineDeliveryPriority.get(delivery);
      if (enginePriority !== undefined) deliveredEnginePriorities.add(enginePriority);
      // The review and engine deliveries carry no key: they hold no finding, so they set no slot.
      if (delivery.keys.length > 0) {
        const slot = attentionSentSlot(delivery.route, delivery.terminal);
        const updated = new Map(next.get(slot));
        const sentAt = now().getTime();
        for (const key of delivery.keys) {
          const prev = updated.get(key);
          updated.set(key, { count: (prev?.count ?? 0) + 1, last_sent_ms: sentAt });
        }
        next.set(slot, updated);
      }
    } else record(delivery, 'send_failed', sent.detail);
  };
  // Review messages use the same blocked and working seat timing as findings.
  // A review start or refusal is housekeeping: the entry carries P3, the priority of the A8 and A9 rules.
  // The message is one entry whatever the number of starts: its lines join with ` · `, not the `; ` of a finding entry.
  const reviewDeliveries: AttentionDeliveryV1[] = [];
  const engineDeliveries: AttentionDeliveryV1[] = [];
  for (const terminal of liveSeatTerminals(board, 'orchestrator')) {
    const notices = reviewNoticesByTerminal.get(terminal.address);
    if (notices !== undefined && notices.length > 0) {
      reviewDeliveries.push({
        route: 'orchestrator',
        terminal: terminal.address,
        timing: deliveryTiming(terminal.status),
        rules: ['review'],
        keys: [],
        text: `[rh-attention] #${input.parent} P3 review: ${notices.map(notice => notice.text).join(' · ')}`,
      });
    }
    if (engineNotices !== undefined && engineNotices.length > 0) {
      for (const priority of ENGINE_NOTICE_PRIORITIES) {
        const group = engineNotices.filter(notice => notice.priority === priority);
        if (group.length === 0) continue;
        const delivery: AttentionDeliveryV1 = {
          route: 'orchestrator',
          terminal: terminal.address,
          timing: deliveryTiming(terminal.status),
          rules: ['engine'],
          keys: [],
          text: `[rh-attention] #${input.parent} ${priority} engine: ${group.map(notice => notice.text).join(' · ')}`,
        };
        engineDeliveryPriority.set(delivery, priority);
        engineDeliveries.push(delivery);
      }
    }
  }
  const deliveries = [...plan.deliveries, ...reviewDeliveries, ...engineDeliveries];
  for (const delivery of deliveries.filter(entry => entry.timing === 'now')) send(delivery);
  const stillBlocked: AttentionDeliveryV1[] = [];
  for (const delivery of deliveries.filter(entry => entry.timing === 'after_wait')) {
    const seconds = Math.floor((end - now().getTime()) / 1000);
    // The Supervisor subscribes to seat transitions. A synchronous hc wait here
    // would block mailbox requests and all other parents until the deadline.
    if (subscribeEvents !== undefined || seconds < 1) {
      stillBlocked.push(delivery);
      continue;
    }
    const waited = input.host.wait(delivery.terminal, seconds);
    if (waited.status === 'failed') {
      markAttempted(delivery);
      record(delivery, 'send_failed', waited.detail);
    } else if (waited.ended) {
      markAttempted(delivery);
      record(delivery, 'terminal_ended', waited.reason);
    } else if (waited.state === 'blocked') stillBlocked.push(delivery);
    else send(delivery);
  }
  const collectAttemptedRefusals = (): Map<string, readonly string[]> => {
    const map = new Map<string, readonly string[]>();
    for (const [terminal, notices] of reviewNoticesByTerminal) {
      if (!attemptedReviewTerminals.has(terminal)) continue;
      const refusals = notices.filter(notice => notice.outcome === 'refused').map(notice => notice.text);
      if (refusals.length > 0) map.set(terminal, refusals);
    }
    return map;
  };
  const remainingEngineNotices = (): readonly AttentionEngineNoticeV1[] =>
    (engineNotices ?? []).filter(notice => !deliveredEnginePriorities.has(notice.priority));
  const windowEndDeliveries = deliveries.filter(entry => entry.timing === 'window_end');
  const wakeReason = await waitForAttentionWindow({ repositoryId, end, now, sleep, subscribeEvents, signal, reviewIntervalMs, tick });
  if (wakeReason !== 'deadline') {
    const refresh = wakeReason !== 'aborted';
    const pendingReviewByTerminal = new Map<string, readonly ReviewWindowNoticeV1[]>();
    if (refresh) {
      for (const [terminal, notices] of reviewNoticesByTerminal) {
        if (!attemptedReviewTerminals.has(terminal)) pendingReviewByTerminal.set(terminal, notices);
      }
    }
    return {
      wake_reason: wakeReason,
      deferred_pending: refresh && (stillBlocked.length > 0 || windowEndDeliveries.length > 0),
      pending_review_by_terminal: pendingReviewByTerminal,
      pending_engine_notices: refresh ? remainingEngineNotices() : [],
      attempted_refusals_by_terminal: refresh ? collectAttemptedRefusals() : new Map(),
    };
  }
  for (const delivery of stillBlocked) {
    const current = input.host.state(delivery.terminal);
    if (current.status === 'failed') {
      markAttempted(delivery);
      record(delivery, 'send_failed', current.detail);
    } else if (current.ended) {
      markAttempted(delivery);
      record(delivery, 'terminal_ended', 'ended before the window end');
    } else if (current.state === 'blocked') {
      markAttempted(delivery);
      record(delivery, 'skipped_blocked', 'blocked at the window end');
    } else send(delivery);
  }
  for (const delivery of windowEndDeliveries) send(delivery);
  return {
    wake_reason: 'deadline',
    deferred_pending: false,
    pending_review_by_terminal: new Map(),
    pending_engine_notices: remainingEngineNotices(),
    attempted_refusals_by_terminal: collectAttemptedRefusals(),
  };
}
