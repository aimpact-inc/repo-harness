import { randomUUID } from 'node:crypto';
import {
  acquireMailboxExecutionSlot,
  canTransitionMailboxWake,
  type MailboxWakeState,
} from '../../core/board/mailbox';
import {
  resolveMailboxWakeRoute,
  wakeRetryDelayMs,
  type MailboxWakeRoute,
} from '../../core/board/mailbox-wake';
import { isBusyWorkerStatus } from '../../core/board/seats-dispatch/desk';
import { hcEvents, type HcEventStream, type HcStreamItem, type HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import type {
  MailboxAssignmentTarget,
  MailboxStore,
  MailboxWakeRecord,
} from './mailbox-store';
import {
  inspectHerdrSeat,
  observeSeatTurn,
  observeTerminal,
  runNativeWakeCommand,
  sendHerdrWake,
  type WakeAdapterOptions,
  type WakeSeatObservation,
} from './mailbox-wake-adapter';

const MAIL_DEBOUNCE_MS = 800;
const HELD_BACKUP_MS = 5_000;
const SUBMITTED_BACKUP_MS = 45_000;
const STREAM_RECONNECT_BASE_MS = 5_000;
const STREAM_RECONNECT_CAP_MS = 45_000;
const MAX_PASSES = 4;

export interface MailboxWakeDispatcherOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly adapter?: WakeAdapterOptions;
  readonly now?: () => number;
}

export interface MailboxWakeDispatcher {
  /** A mailbox mutation occurred: debounce one check (about 1 s). */
  notify(): void;
  close(): void;
}

type SeatCheck =
  | { readonly kind: 'ready'; readonly baselineTurn: number | null }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'unavailable' };

interface StreamSlot {
  stream: HcEventStream | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  delay: number;
}

function transitionWake(store: MailboxStore, wake: MailboxWakeRecord, to: MailboxWakeState): boolean {
  if (wake.state === to) return true;
  if (wake.state === 'closed' || wake.state === 'sent') return false;
  if (!canTransitionMailboxWake(wake.state, to)) return false;
  store.setWakeState(wake.wake_id, to);
  return true;
}

function persistRoute(store: MailboxStore, wake: MailboxWakeRecord, route: MailboxWakeRoute): void {
  if (wake.mode === route.mode && wake.reason === route.reason) return;
  store.setWakeMode(wake.wake_id, route.mode, route.reason);
}

function persistUnavailable(store: MailboxStore, wake: MailboxWakeRecord, reason: 'wake_mode_unavailable' | 'turn_end_unobservable'): void {
  store.setWakeMode(wake.wake_id, 'unavailable', reason);
}

function releaseWakeSlot(store: MailboxStore, wake: MailboxWakeRecord): boolean {
  const slot = store.findSlotByWake(wake.wake_id);
  if (slot === null) return false;
  store.deleteSlot(slot.assignment_id, slot.session_id);
  return true;
}

function closeWake(store: MailboxStore, wake: MailboxWakeRecord): boolean {
  const released = releaseWakeSlot(store, wake);
  if (wake.retry_at !== null) store.setWakeRetry(wake.wake_id, wake.attempts, null);
  store.setWakeState(wake.wake_id, 'closed');
  return released;
}

function toHeld(store: MailboxStore, wake: MailboxWakeRecord): void {
  if (wake.state === 'pending') transitionWake(store, wake, 'held');
  else if (wake.state === 'unavailable' && transitionWake(store, wake, 'pending')) {
    const next = store.findWake(wake.wake_id);
    if (next !== null) transitionWake(store, next, 'held');
  }
}

function toUnavailable(store: MailboxStore, wake: MailboxWakeRecord, reason: 'wake_mode_unavailable' | 'turn_end_unobservable'): void {
  persistUnavailable(store, wake, reason);
  if (wake.state === 'pending' || wake.state === 'held') transitionWake(store, wake, 'unavailable');
}

function stateFromEvent(event: string, data: Readonly<Record<string, unknown>> | null): string | null {
  if (data === null) return null;
  if (event === 'turn') return typeof data.state === 'string' ? data.state : null;
  if (event === 'status') {
    const raw = data.status;
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object' && raw !== null && typeof (raw as { state?: unknown }).state === 'string') {
      return (raw as { state: string }).state;
    }
    return typeof data.state === 'string' ? data.state : null;
  }
  return null;
}

export function startMailboxWakeDispatcher(
  store: MailboxStore,
  options: MailboxWakeDispatcherOptions = {},
): MailboxWakeDispatcher {
  const env = options.adapter?.env ?? options.env ?? process.env;
  const adapter: WakeAdapterOptions = {
    env,
    ...(options.adapter?.timeoutMs === undefined ? {} : { timeoutMs: options.adapter.timeoutMs }),
  };
  const now = options.now ?? (() => Date.now());
  let closed = false;
  let checking = false;
  let pendingCheck = false;
  let releasedDuringCheck = false;
  let mailTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let eventTimer: ReturnType<typeof setTimeout> | null = null;
  const streams = new Map<string, StreamSlot>();

  const checkSeat = async (route: MailboxWakeRoute, target: MailboxAssignmentTarget): Promise<SeatCheck> => {
    if (route.transport === 'herdr_send') {
      if (route.hc_address === undefined) return { kind: 'unavailable' };
      const inspected = await inspectHerdrSeat(target.seat, route.hc_address, adapter);
      if (inspected.ok) return { kind: 'ready', baselineTurn: inspected.turn };
      return inspected.kind === 'unavailable' ? { kind: 'unavailable' } : { kind: 'blocked' };
    }
    if (route.transport === 'command') {
      if (target.hc_address === null) return { kind: 'unavailable' };
      const observed = await observeSeatTurn(target.seat, target.hc_address, adapter);
      if (observed === null) return { kind: 'unavailable' };
      if (!observed.matched || !observed.live) return { kind: 'blocked' };
      if (isBusyWorkerStatus(observed.statusState)) return { kind: 'blocked' };
      return { kind: 'ready', baselineTurn: observed.turn };
    }
    if (target.hc_address !== null) {
      const observed = await observeSeatTurn(target.seat, target.hc_address, adapter);
      if (observed !== null) {
        if (!observed.matched || !observed.live) return { kind: 'blocked' };
        if (isBusyWorkerStatus(observed.statusState)) return { kind: 'blocked' };
        return { kind: 'ready', baselineTurn: observed.turn };
      }
    }
    return { kind: 'ready', baselineTurn: null };
  };

  const ended = (wake: MailboxWakeRecord, observed: WakeSeatObservation): boolean =>
    wake.turn_base !== null
    && observed.matched
    && observed.live
    && observed.turn > wake.turn_base
    && !isBusyWorkerStatus(observed.statusState);

  const confirmSentEnd = async (wake: MailboxWakeRecord, target: MailboxAssignmentTarget): Promise<void> => {
    if (store.findSlotByWake(wake.wake_id) === null) return;
    if (wake.submission !== 'submitted' && wake.submission !== 'submitting' && wake.submission !== 'unknown') return;
    if (target.hc_address === null || wake.turn_base === null) return;
    const observed = await observeSeatTurn(wake.seat, target.hc_address, adapter);
    if (closed || observed === null || !ended(wake, observed)) return;
    if (releaseWakeSlot(store, wake)) releasedDuringCheck = true;
  };

  const recoverUnknown = async (wake: MailboxWakeRecord, target: MailboxAssignmentTarget): Promise<void> => {
    if (target.hc_address === null || wake.turn_base === null) return;
    const observed = await observeSeatTurn(wake.seat, target.hc_address, adapter);
    if (closed || observed === null || !ended(wake, observed)) return;
    if (wake.state === 'pending') transitionWake(store, wake, 'sent');
    if (releaseWakeSlot(store, wake)) releasedDuringCheck = true;
  };

  const processWake = async (wakeId: string): Promise<void> => {
    let wake = store.findWake(wakeId);
    if (wake === null || wake.state === 'closed') return;
    const target = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
    if (target === null || target.host === null) return;

    if (wake.state === 'sent') {
      await confirmSentEnd(wake, target);
      return;
    }
    if (wake.submission === 'submitting' || wake.submission === 'unknown') {
      if (wake.submission === 'submitting') {
        store.setWakeSubmission(wake.wake_id, 'unknown');
        wake = store.findWake(wakeId)!;
      }
      await recoverUnknown(wake, target);
      return;
    }
    if (wake.submission === 'submitted') return;

    const batch = store.queuedSeatBatch(wake.seat.assignment_id);
    if (batch === null) {
      if (closeWake(store, wake)) releasedDuringCheck = true;
      return;
    }
    if (batch.max_seq > wake.seq || wake.message_id !== batch.message_id) {
      wake = store.setWakeBatch(wake.wake_id, batch.message_id, batch.max_seq);
    }

    const route = resolveMailboxWakeRoute({
      host: target.host,
      native_session_id: target.native_session_id,
      hc_address: target.hc_address,
    });
    persistRoute(store, wake, route);
    if (route.mode === 'unavailable') {
      if (releaseWakeSlot(store, wake)) releasedDuringCheck = true;
      if (wake.state === 'pending' || wake.state === 'held') transitionWake(store, wake, 'unavailable');
      return;
    }

    const nowMs = now();
    if (wake.retry_at !== null && wake.retry_at > nowMs) {
      if (wake.state === 'pending') transitionWake(store, wake, 'held');
      return;
    }

    let slot = store.findSlotByWake(wake.wake_id);
    if (slot === null) {
      const occupied = store.findSlot(wake.seat.assignment_id, wake.seat.session_id);
      const acquired = acquireMailboxExecutionSlot(occupied, wake.seat, wake.wake_id);
      if (acquired === null) {
        toHeld(store, wake);
        return;
      }
      store.writeSlot(acquired);
      slot = acquired;
    }
    const current = store.findWake(wakeId)!;
    if (current.state === 'sent' || current.state === 'closed') return;

    const seat = await checkSeat(route, target);
    if (closed) return;
    if (seat.kind === 'blocked') {
      toHeld(store, current);
      return;
    }
    if (seat.kind === 'unavailable') {
      const reason = route.transport === 'command' ? 'turn_end_unobservable' : 'wake_mode_unavailable';
      persistRoute(store, current, route);
      persistUnavailable(store, current, reason);
      if (current.state === 'pending' || current.state === 'held') transitionWake(store, current, 'unavailable');
      if (releaseWakeSlot(store, current)) releasedDuringCheck = true;
      return;
    }
    if (seat.baselineTurn !== null) store.setWakeTurnBase(wakeId, seat.baselineTurn);
    let ready = store.findWake(wakeId)!;
    if (ready.state === 'held' || ready.state === 'unavailable') {
      if (!transitionWake(store, ready, 'pending')) return;
      ready = store.findWake(wakeId)!;
    }
    if (ready.state !== 'pending') return;
    if (route.transport === 'extension_send_message') return;

    const attempts = ready.attempts + 1;
    store.setWakeRetry(wakeId, attempts, null);
    store.setWakeSubmission(wakeId, 'submitting');
    const outcome = route.transport === 'herdr_send'
      ? await sendHerdrWake(route.hc_address!, adapter)
      : await runNativeWakeCommand(route, adapter);
    if (closed) return;
    wake = store.findWake(wakeId);
    if (wake === null || wake.state === 'closed') return;
    switch (outcome.kind) {
      case 'submitted':
        store.setWakeSubmission(wakeId, 'submitted');
        transitionWake(store, wake, 'sent');
        return;
      case 'failed': {
        const retryAt = now() + wakeRetryDelayMs(attempts);
        store.setWakeSubmission(wakeId, 'failed');
        store.setWakeRetry(wakeId, attempts, retryAt);
        toHeld(store, wake);
        return;
      }
      case 'unknown':
        store.setWakeSubmission(wakeId, 'unknown');
        return;
      case 'unavailable': {
        const reason = route.transport === 'command' ? 'turn_end_unobservable' : 'wake_mode_unavailable';
        persistUnavailable(store, wake, reason);
        store.setWakeSubmission(wakeId, 'failed');
        store.setWakeRetry(wakeId, attempts, now() + wakeRetryDelayMs(attempts));
        toUnavailable(store, wake, reason);
        releaseWakeSlot(store, wake);
        return;
      }
    }
  };

  const triggerEventCheck = (): void => {
    if (closed || eventTimer !== null) return;
    eventTimer = setTimeout(() => {
      eventTimer = null;
      void requestCheck();
    }, 0);
    eventTimer.unref?.();
  };

  const applySnapshot = (terminals: readonly HcTerminal[]): void => {
    let needsCheck = false;
    for (const wake of store.listWakes()) {
      if (wake.state === 'closed') continue;
      const target = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
      if (target === null || target.hc_address === null) continue;
      const terminal = terminals.find(row => row.address === target.hc_address);
      if (terminal === undefined) continue;
      const observed = observeTerminal(wake.seat, target.hc_address, terminal);
      if (ended(wake, observed) && (wake.state === 'sent' || wake.submission === 'unknown')) {
        if (wake.state === 'pending') transitionWake(store, wake, 'sent');
        if (releaseWakeSlot(store, wake)) releasedDuringCheck = true;
        needsCheck = true;
      } else if ((wake.state === 'pending' || wake.state === 'held' || wake.state === 'unavailable')
        && (wake.submission === 'not_attempted' || wake.submission === 'failed')
        && !isBusyWorkerStatus(observed.statusState)) {
        needsCheck = true;
      }
    }
    if (needsCheck) triggerEventCheck();
  };

  const handleStreamItem = (item: HcStreamItem): void => {
    if (closed) return;
    if (item.type === 'snapshot' || item.type === 'missed') {
      applySnapshot(item.terminals);
      return;
    }
    const target = store.listWakes().some(wake => {
      if (wake.state === 'closed') return false;
      const active = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
      return active?.hc_address === item.terminal;
    });
    if (!target) return;
    if (item.event === 'status' || item.event === 'turn') {
      const status = stateFromEvent(item.event, item.data);
      if (status !== null && !isBusyWorkerStatus(status)) triggerEventCheck();
      return;
    }
    if (item.event === 'exited' || item.event === 'finished' || item.event === 'removed') triggerEventCheck();
  };

  const scheduleStreamConnect = (repositoryId: string, slot: StreamSlot, delay: number): void => {
    if (closed || slot.reconnectTimer !== null) return;
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      connectStream(repositoryId, slot);
    }, delay);
    slot.reconnectTimer.unref?.();
  };

  const connectStream = (repositoryId: string, slot: StreamSlot): void => {
    if (closed || slot.stream !== null) return;
    let stream: HcEventStream;
    try {
      stream = hcEvents({ [RH_LABEL.repository]: repositoryId }, handleStreamItem, { env });
    } catch {
      slot.delay = Math.min(STREAM_RECONNECT_CAP_MS, slot.delay * 2);
      scheduleStreamConnect(repositoryId, slot, slot.delay);
      return;
    }
    slot.stream = stream;
    const onDone = (): void => {
      if (slot.stream !== stream) return;
      slot.stream = null;
      if (closed) return;
      slot.delay = Math.min(STREAM_RECONNECT_CAP_MS, slot.delay * 2);
      scheduleStreamConnect(repositoryId, slot, slot.delay);
    };
    stream.done.then(onDone, onDone);
  };

  const syncStreams = (wakes: readonly MailboxWakeRecord[]): void => {
    for (const wake of wakes) {
      if (wake.state === 'closed' || wake.state === 'unavailable') continue;
      const target = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
      if (target === null || target.hc_address === null) continue;
      if (streams.has(wake.seat.repository_id)) continue;
      const slot: StreamSlot = { stream: null, reconnectTimer: null, delay: STREAM_RECONNECT_BASE_MS };
      streams.set(wake.seat.repository_id, slot);
      connectStream(wake.seat.repository_id, slot);
    }
  };

  const armNext = (): void => {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (closed) return;
    const nowMs = now();
    let due = Number.POSITIVE_INFINITY;
    for (const wake of store.listWakes()) {
      if (wake.state === 'closed') continue;
      if (wake.state === 'sent') {
        if (store.findSlotByWake(wake.wake_id) !== null) due = Math.min(due, nowMs + SUBMITTED_BACKUP_MS);
        continue;
      }
      if (wake.retry_at !== null) due = Math.min(due, wake.retry_at);
      else due = Math.min(due, nowMs + HELD_BACKUP_MS);
    }
    if (!Number.isFinite(due)) return;
    const delay = Math.max(25, due - nowMs);
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      void requestCheck();
    }, delay);
    wakeTimer.unref?.();
  };

  const executeCheck = async (): Promise<void> => {
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      if (closed) return;
      releasedDuringCheck = false;
      const wakes = store.listWakes();
      syncStreams(wakes);
      for (const wake of wakes) {
        if (closed) return;
        try { await processWake(wake.wake_id); } catch { /* keep the daemon serving other seats */ }
      }
      for (const queued of store.listQueuedSeats()) {
        if (closed) return;
        if (queued.host === null) continue;
        const seatWakes = store.listWakes().filter(wake =>
          wake.seat.assignment_id === queued.seat.assignment_id
          && wake.seat.session_id === queued.seat.session_id);
        if (seatWakes.some(wake => wake.state === 'pending' || wake.state === 'held' || wake.state === 'unavailable')) continue;
        const lastSubmitted = store.lastSubmittedWakeSeq(queued.seat.assignment_id, queued.seat.session_id);
        if (lastSubmitted !== null && queued.max_seq <= lastSubmitted) continue;
        const route = resolveMailboxWakeRoute({
          host: queued.host,
          native_session_id: queued.native_session_id,
          hc_address: queued.hc_address,
        });
        const wake = store.insertWake({
          wake_id: randomUUID(),
          message_id: queued.message_id,
          seq: queued.max_seq,
          seat: queued.seat,
          state: 'pending',
          mode: route.mode,
          reason: route.reason,
          submission: 'not_attempted',
          attempts: 0,
          retry_at: null,
          turn_base: null,
          created_at: new Date(now()).toISOString(),
        });
        try { await processWake(wake.wake_id); } catch { /* keep the daemon serving other seats */ }
      }
      syncStreams(store.listWakes());
      if (!releasedDuringCheck) break;
    }
  };

  async function requestCheck(): Promise<void> {
    if (closed) return;
    if (checking) {
      pendingCheck = true;
      return;
    }
    checking = true;
    try {
      do {
        pendingCheck = false;
        await executeCheck();
      } while (pendingCheck && !closed);
    } catch {
      /* keep the daemon serving even if a check is interrupted by shutdown */
    } finally {
      checking = false;
      armNext();
    }
  }

  const notify = (): void => {
    if (closed) return;
    if (mailTimer !== null) clearTimeout(mailTimer);
    mailTimer = setTimeout(() => {
      mailTimer = null;
      void requestCheck();
    }, MAIL_DEBOUNCE_MS);
    mailTimer.unref?.();
  };

  const initialTimer = setTimeout(() => { void requestCheck(); }, 0);
  initialTimer.unref?.();

  return {
    notify,
    close() {
      if (closed) return;
      closed = true;
      if (mailTimer !== null) clearTimeout(mailTimer);
      if (wakeTimer !== null) clearTimeout(wakeTimer);
      if (eventTimer !== null) clearTimeout(eventTimer);
      if (initialTimer !== null) clearTimeout(initialTimer);
      mailTimer = null;
      wakeTimer = null;
      eventTimer = null;
      for (const slot of streams.values()) {
        if (slot.reconnectTimer !== null) clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = null;
        slot.stream?.close();
        slot.stream = null;
      }
      streams.clear();
    },
  };
}
