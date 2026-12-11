import {
  classifyAdvisorTimerSeatEvent,
  extractBotIssueEventNumber,
  type AdvisorTimerWakeKind,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import { isBusyWorkerStatus } from '../../../core/board/seats-dispatch/desk';
import { isWorkerSeat, type SeatId } from '../../../core/board/seats-settings';
import { HerdrCoreError, type HcEventStream, type HcStreamItem } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';
import {
  AUTOPILOT_STATE_REFRESH_MS,
  type AdvisorTimerEventSubscriber,
  type AdvisorTimerIssueEventSubscriber,
  type AdvisorTimerIssueEventSubscription,
} from './advisor-timer-shared';

type AdvisorTimerSeatWakeKind = Exclude<AdvisorTimerWakeKind, 'issue_changed'>;

const WAKE_PRIORITY: Readonly<Record<AdvisorTimerSeatWakeKind, number>> = {
  advisor_ready: 5,
  worker_changed: 4,
  orchestrator_ready: 2,
  missed: 1,
};

function extractSeatLabel(labels: unknown): { readonly service: boolean; readonly seat: string | undefined } {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    return { service: false, seat: undefined };
  }
  const record = labels as Record<string, unknown>;
  const seat = record[RH_LABEL.seat];
  return {
    service: record[RH_LABEL.service] !== undefined,
    seat: typeof seat === 'string' ? seat : undefined,
  };
}

function extractEventStatusState(event: string, data: Readonly<Record<string, unknown>>): string | null {
  if (event === 'turn') return typeof data.state === 'string' ? data.state : null;
  if (event === 'status') {
    const raw = data.status;
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object' && raw !== null && typeof (raw as { state?: unknown }).state === 'string') {
      return (raw as { state: string }).state;
    }
    if (typeof data.state === 'string') return data.state;
  }
  return null;
}

export interface AdvisorTimerWakeConsumption {
  readonly wake: AdvisorTimerWakeKind | null;
  readonly worker_changed: boolean;
  readonly missed: boolean;
  readonly issue_changed: boolean;
  readonly issue_refs: readonly number[];
}

export interface AdvisorTimerWakeHub {
  consumeNextWake(): AdvisorTimerWakeConsumption;
  waitOrTimeout(ms: number): Promise<void>;
  close(): void;
}

export function createAdvisorTimerWakeHub(
  repositoryId: number,
  subscribe: AdvisorTimerEventSubscriber | null,
  reconnectMs: number,
  signal?: AbortSignal,
  issueEvents?: {
    readonly subscribe: AdvisorTimerIssueEventSubscriber;
    readonly repository?: string;
  },
): AdvisorTimerWakeHub {
  const initialReconnectMs = Math.max(10, reconnectMs);
  let closed = false;
  let connectedOnce = false;
  let stream: HcEventStream | null = null;
  let issueSubscription: AdvisorTimerIssueEventSubscription | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let issueReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let nextReconnectMs = initialReconnectMs;
  let nextIssueReconnectMs = initialReconnectMs;
  let snapshotSeq = -1;
  const terminalSeats = new Map<string, string | undefined>();
  const busyWorkers = new Set<string>();
  let nextSeatWake: AdvisorTimerSeatWakeKind | null = null;
  let pendingWorkerWake = false;
  let pendingMissedWake = false;
  let pendingIssueWake = false;
  const pendingIssueRefs = new Set<number>();
  let waiter: (() => void) | null = null;

  const triggerWake = (kind: AdvisorTimerWakeKind, issueRef?: number | null): void => {
    if (closed) return;
    if (kind === 'issue_changed') {
      pendingIssueWake = true;
      if (issueRef !== undefined && issueRef !== null) pendingIssueRefs.add(issueRef);
    } else {
      if (kind === 'worker_changed') pendingWorkerWake = true;
      if (kind === 'missed') pendingMissedWake = true;
      nextSeatWake = nextSeatWake === null || WAKE_PRIORITY[kind] > WAKE_PRIORITY[nextSeatWake]
        ? kind
        : nextSeatWake;
    }
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake();
    }
  };

  const handleItem = (item: HcStreamItem): void => {
    if (closed) return;
    if (item.type === 'snapshot' || item.type === 'missed') {
      nextReconnectMs = initialReconnectMs;
      snapshotSeq = item.seq;
      terminalSeats.clear();
      const nextBusyWorkers = new Set<string>();
      for (const terminal of item.terminals) {
        if (terminal.labels[RH_LABEL.service] === undefined) {
          const seat = terminal.labels[RH_LABEL.seat];
          terminalSeats.set(terminal.address, seat);
          if (
            terminal.state === 'live'
            && seat !== undefined
            && isWorkerSeat(seat as SeatId)
            && isBusyWorkerStatus(terminal.status?.state ?? null)
          ) {
            nextBusyWorkers.add(terminal.address);
          }
        }
      }
      const workerCompleted = (item.type === 'missed' || connectedOnce)
        && [...busyWorkers].some(address => !nextBusyWorkers.has(address));
      busyWorkers.clear();
      for (const address of nextBusyWorkers) busyWorkers.add(address);
      if (workerCompleted) triggerWake('worker_changed');
      if (item.type === 'missed' || connectedOnce) triggerWake('missed');
      connectedOnce = true;
      return;
    }
    if (item.seq <= snapshotSeq || item.data === null) return;
    const { terminal: address, event, data } = item;
    if (event === 'created') {
      const { service, seat } = extractSeatLabel(data.labels);
      if (!service) terminalSeats.set(address, seat);
      if (!service && seat !== undefined && isWorkerSeat(seat as SeatId)) {
        const createdState = extractEventStatusState('status', data);
        if (data.state !== 'finished' && isBusyWorkerStatus(createdState)) {
          busyWorkers.add(address);
        }
      }
      return;
    }
    if (event === 'labels') {
      const rawLabels = data.labels ?? (typeof data.record === 'object' && data.record !== null
        ? (data.record as Record<string, unknown>).labels
        : undefined);
      const { service, seat } = extractSeatLabel(rawLabels);
      if (service) {
        terminalSeats.delete(address);
        busyWorkers.delete(address);
      } else {
        terminalSeats.set(address, seat);
        if (seat === undefined || !isWorkerSeat(seat as SeatId)) busyWorkers.delete(address);
      }
      return;
    }
    const seat = terminalSeats.get(address);
    if (event === 'removed') {
      terminalSeats.delete(address);
      busyWorkers.delete(address);
    }
    const statusState = extractEventStatusState(event, data);
    const kind = classifyAdvisorTimerSeatEvent(seat, event, statusState);
    if (seat !== undefined && isWorkerSeat(seat as SeatId)) {
      if (kind === 'worker_changed') {
        busyWorkers.delete(address);
      } else if ((event === 'turn' || event === 'status') && statusState !== null && isBusyWorkerStatus(statusState)) {
        busyWorkers.add(address);
      }
    }
    if (kind !== null) triggerWake(kind);
  };

  const scheduleReconnect = (): void => {
    if (closed || subscribe === null || reconnectTimer !== null) return;
    const delay = nextReconnectMs;
    nextReconnectMs = Math.min(nextReconnectMs * 2, AUTOPILOT_STATE_REFRESH_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = (): void => {
    if (closed || subscribe === null || stream !== null) return;
    let next: HcEventStream;
    try {
      next = subscribe({ [RH_LABEL.repository]: String(repositoryId) }, handleItem);
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
      scheduleReconnect();
      return;
    }
    stream = next;
    const onEnd = () => {
      if (stream !== next) return;
      stream = null;
      if (!closed) scheduleReconnect();
    };
    next.done.then(onEnd, onEnd);
  };

  const scheduleIssueReconnect = (): void => {
    if (closed || issueEvents === undefined || issueReconnectTimer !== null) return;
    const delay = nextIssueReconnectMs;
    nextIssueReconnectMs = Math.min(nextIssueReconnectMs * 2, AUTOPILOT_STATE_REFRESH_MS);
    issueReconnectTimer = setTimeout(() => {
      issueReconnectTimer = null;
      connectIssueEvents();
    }, delay);
    issueReconnectTimer.unref?.();
  };

  const connectIssueEvents = (): void => {
    if (closed || issueEvents === undefined || issueSubscription !== null) return;
    let next: AdvisorTimerIssueEventSubscription;
    try {
      next = issueEvents.subscribe(repositoryId, (event) => {
        if (closed) return;
        const issueRef = extractBotIssueEventNumber(event, issueEvents.repository);
        if (issueRef !== null) {
          nextIssueReconnectMs = initialReconnectMs;
          triggerWake('issue_changed', issueRef);
        }
      });
    } catch {
      scheduleIssueReconnect();
      return;
    }
    issueSubscription = next;
    const onEnd = () => {
      if (issueSubscription !== next) return;
      issueSubscription = null;
      if (!closed) scheduleIssueReconnect();
    };
    next.done?.then(onEnd, onEnd);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (issueReconnectTimer !== null) {
      clearTimeout(issueReconnectTimer);
      issueReconnectTimer = null;
    }
    const current = stream;
    stream = null;
    current?.close();
    const currentIssue = issueSubscription;
    issueSubscription = null;
    currentIssue?.close();
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake();
    }
  };

  if (signal !== undefined) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  }

  connect();
  connectIssueEvents();

  return {
    consumeNextWake(): AdvisorTimerWakeConsumption {
      const seatWake = nextSeatWake;
      const workerChanged = pendingWorkerWake;
      const missed = pendingMissedWake;
      const issueChanged = pendingIssueWake;
      const issueRefs = [...pendingIssueRefs];
      nextSeatWake = null;
      pendingWorkerWake = false;
      pendingMissedWake = false;
      pendingIssueWake = false;
      pendingIssueRefs.clear();
      return {
        wake: seatWake ?? (issueChanged ? 'issue_changed' : null),
        worker_changed: workerChanged,
        missed,
        issue_changed: issueChanged,
        issue_refs: issueRefs,
      };
    },
    waitOrTimeout(ms: number): Promise<void> {
      if (closed || nextSeatWake !== null || pendingWorkerWake || pendingMissedWake || pendingIssueWake) {
        return Promise.resolve();
      }
      if (subscribe !== null && stream === null && reconnectTimer === null) connect();
      if (issueEvents !== undefined && issueSubscription === null && issueReconnectTimer === null) connectIssueEvents();
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, Math.max(1, ms));
        waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    close,
  };
}
