import { isReviewSeat, isWorkerSeat } from '../../core/board/seats-settings';
import type { BoardV1 } from '../../core/board/board-contract';
import { BoardSourceError } from '../../core/board/source';
import { HerdrCoreError, hcEvents, type HcEventStream, type HcStreamItem } from '../terminal/herdr-core';
import { RH_LABEL, type HcLabels } from '../terminal/herdr-labels';
import { BoardCollectError, GhOutputLimitError, type ConcurrencyLimiter } from './collect-gh';

export class AttentionWatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttentionWatchError';
  }
}

export type SupervisorEventSubscriber = (labels: HcLabels, onItem: (item: HcStreamItem) => void) => HcEventStream;

const MINUTE = 60_000;
export function supervisorObservationWindowMs(board: BoardV1): number {
  const live = board.execution.status === 'observed'
    && board.execution.terminals.some(terminal =>
      terminal.seat_status === 'observed' && terminal.state === 'live'
      && (isWorkerSeat(terminal.seat) || isReviewSeat(terminal.seat)));
  return live ? 15 * MINUTE : 60 * MINUTE;
}

export const SUPERVISOR_COLLECT_BACKOFF_MS: readonly [number, number, number] = Object.freeze([1 * MINUTE, 5 * MINUTE, 15 * MINUTE]);
const SEAT_WAKE_EVENTS: ReadonlySet<string> = new Set(['status', 'turn', 'exited', 'finished', 'removed']);

export interface SupervisorWindowInput {
  readonly parent: number;
  readonly repo_root?: string;
  readonly repository_id?: number;
  readonly schedule?: ConcurrencyLimiter;
  readonly deliver: boolean;
  readonly on_deadline?: (nextCheckMs: number | null) => void | Promise<void>;
  readonly collect: () => BoardV1 | Promise<BoardV1>;
  readonly previous?: BoardV1 | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly subscribe_events?: SupervisorEventSubscriber;
  readonly signal?: AbortSignal;
}

function isRecoverableCollectError(error: unknown): error is BoardCollectError | BoardSourceError {
  if (error instanceof GhOutputLimitError) return false;
  return error instanceof BoardCollectError || error instanceof BoardSourceError;
}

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

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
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

function sleepUntilHcEventOrDeadline(options: {
  readonly repositoryId: number;
  readonly end: number;
  readonly now: () => Date;
  readonly subscribeEvents?: SupervisorEventSubscriber;
  readonly signal?: AbortSignal;
}): Promise<'event' | 'deadline' | 'aborted'> {
  const { repositoryId, end, now, signal } = options;
  if (signal?.aborted) return Promise.resolve('aborted');
  if (end - now().getTime() <= 0) return Promise.resolve('deadline');
  const subscribe = options.subscribeEvents ?? ((labels, onItem) => hcEvents(labels, onItem));
  return new Promise((resolve, reject) => {
    let settled = false;
    let stream: HcEventStream | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let snapshotSeq = -1;
    const seatTerminals = new Set<string>();
    const cleanup = () => {
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      const active = stream;
      stream = null;
      active?.close();
    };
    const finish = (reason: 'event' | 'deadline' | 'aborted') => {
      if (settled) return;
      cleanup();
      resolve(reason);
    };
    const onAbort = () => finish('aborted');
    const onDeadline = () => finish('deadline');
    const handleItem = (item: HcStreamItem) => {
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
    deadlineTimer = setTimeout(onDeadline, Math.max(1, end - now().getTime()));
    try {
      const active = subscribe({ [RH_LABEL.repository]: String(repositoryId) }, handleItem);
      const onEnd = () => { if (stream === active) stream = null; };
      active.done.then(onEnd, onEnd);
      if (settled) active.close();
      else stream = active;
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) {
        cleanup();
        reject(error);
        return;
      }
    }
  });
}

/**
 * Run one Supervisor observation window for BBS and PM work wake.
 * Collects the board once, publishes via `on_deadline`, and sleeps until the next seat transition or window deadline.
 */
export async function runSupervisorWindow(input: SupervisorWindowInput, failures = 0): Promise<number> {
  const now = input.now ?? (() => new Date());
  const sleep = input.sleep ?? (ms => sleepFor(ms, input.signal));
  const collect = async () => {
    input.signal?.throwIfAborted();
    try {
      return { board: await input.collect() };
    } catch (error) {
      if (!isRecoverableCollectError(error)) throw error;
      return { collect_error: error };
    }
  };
  const tick = await (input.schedule === undefined ? collect() : input.schedule(collect));
  if (input.signal?.aborted) return failures;
  if ('collect_error' in tick) {
    const nextFailures = failures + 1;
    const delay = SUPERVISOR_COLLECT_BACKOFF_MS[Math.min(nextFailures - 1, SUPERVISOR_COLLECT_BACKOFF_MS.length - 1)]!;
    await sleep(delay);
    return nextFailures;
  }
  const { board } = tick;
  if (input.on_deadline) {
    await input.on_deadline(null);
    if (input.signal?.aborted) return 0;
  }
  const end = now().getTime() + supervisorObservationWindowMs(board);
  if (input.repository_id !== undefined && (input.subscribe_events !== undefined || input.sleep === undefined)) {
    await sleepUntilHcEventOrDeadline({
      repositoryId: input.repository_id,
      end,
      now,
      subscribeEvents: input.subscribe_events,
      signal: input.signal,
    });
  } else {
    await sleep(Math.max(0, end - now().getTime()));
  }
  return 0;
}
