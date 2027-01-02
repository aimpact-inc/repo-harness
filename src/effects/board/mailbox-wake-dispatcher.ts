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

export type MailboxDeliveryReader = Pick<MailboxStore,
  'findMessage' | 'findPmMessage' | 'findSeatByAssignmentId' | 'findActiveSeatByAssignmentId' | 'listWakes'>;

export interface MailboxWakeDispatcherOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly adapter?: WakeAdapterOptions;
  readonly observeDelivery?: (delivery: MailboxDeliveryReader) => void;
  readonly now?: () => number;
  readonly mailDebounceMs?: number;
  readonly heldBackupMs?: number;
  readonly submittedBackupMs?: number;
  readonly streamReconnectBaseMs?: number;
  readonly streamReconnectCapMs?: number;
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

function releaseWakeSlot(store: MailboxStore, wake: MailboxWakeRecord): boolean {
  const slot = store.findSlotByWake(wake.wake_id);
  if (slot === null) return false;
  store.deleteSlot(slot.assignment_id, slot.session_id);
  return true;
}

// Mailbox RPCs can claim, finish, or fail a wake while hc is reading the pane.
// Apply the observation only to the same attempt under the same lease.
function observedWake(store: MailboxStore, before: MailboxWakeRecord): MailboxWakeRecord | null {
  const current = store.findWake(before.wake_id);
  if (current === null || current.state !== before.state || current.submission !== before.submission
    || current.attempts !== before.attempts || current.retry_at !== before.retry_at) return null;
  const slot = store.findSlot(current.seat.assignment_id, current.seat.session_id);
  return slot?.wake_id === current.wake_id ? current : null;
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
  persistRoute(store, wake, { mode: 'unavailable', reason });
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
  const mailDebounceMs = options.mailDebounceMs ?? MAIL_DEBOUNCE_MS;
  const heldBackupMs = options.heldBackupMs ?? HELD_BACKUP_MS;
  const submittedBackupMs = options.submittedBackupMs ?? SUBMITTED_BACKUP_MS;
  const streamReconnectBaseMs = options.streamReconnectBaseMs ?? STREAM_RECONNECT_BASE_MS;
  const streamReconnectCapMs = options.streamReconnectCapMs ?? STREAM_RECONNECT_CAP_MS;
  let closed = false;
  let checking = false;
  let pendingCheck = false;
  let releasedDuringCheck = false;
  let checkFailed = false;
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
      if (observed === null || !observed.live) return { kind: 'unavailable' };
      if (!observed.matched) return { kind: 'blocked' };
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

  const storedObserveTarget = (wake: MailboxWakeRecord): MailboxAssignmentTarget | null => {
    const active = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
    if (active !== null) return active;
    if (wake.state === 'sent' || wake.submission === 'submitted' || wake.submission === 'submitting' || wake.submission === 'unknown') {
      return store.findTargetByAssignmentId(wake.seat.assignment_id);
    }
    return null;
  };

  const dispatcherErrorCode = (error: unknown): string => {
    if (error !== null && typeof error === 'object') {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.length > 0) return code;
    }
    if (error instanceof Error && error.name.length > 0) return error.name;
    return 'mailbox_dispatcher_error';
  };

  const recordError = (error: unknown): void => {
    checkFailed = true;
    store.setDispatcherError(dispatcherErrorCode(error), new Date(now()).toISOString());
  };

  const ended = (wake: MailboxWakeRecord, observed: WakeSeatObservation): boolean => {
    if (!observed.matched) return false;
    if (!observed.live) return true;
    if (wake.turn_base === null || observed.turn === null) return false;
    return observed.turn > wake.turn_base && !isBusyWorkerStatus(observed.statusState);
  };

  const confirmTurnEnd = async (wake: MailboxWakeRecord, target: MailboxAssignmentTarget): Promise<void> => {
    if (target.hc_address === null || store.findSlotByWake(wake.wake_id) === null) return;
    const observed = await observeSeatTurn(wake.seat, target.hc_address, adapter);
    if (closed || observed === null || !ended(wake, observed)) return;
    const current = observedWake(store, wake);
    if (current === null) return;
    if (current.state === 'pending') transitionWake(store, current, 'sent');
    if (releaseWakeSlot(store, current)) releasedDuringCheck = true;
  };

  const processWake = async (wakeId: string): Promise<void> => {
    let wake = store.findWake(wakeId);
    if (wake === null || wake.state === 'closed') return;
    // An old native role is history, not a wake destination. A definitely
    // unsubmitted attempt may close; a submitted or unknown attempt must still
    // retain/reconcile its real lease and turn evidence below.
    if (wake.seat.role === 'orchestrator' && (wake.submission === 'not_attempted' || wake.submission === 'failed')) {
      if (wake.state !== 'sent') closeWake(store, wake);
      return;
    }
    const active = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
    if (active !== null && active.host === null) return;

    if (wake.submission === 'submitted' || wake.submission === 'submitting' || wake.submission === 'unknown') {
      const stored = active ?? store.findTargetByAssignmentId(wake.seat.assignment_id);
      if (stored !== null) await confirmTurnEnd(wake, stored);
      return;
    }
    if (wake.state === 'sent') return;

    if (active === null) {
      const stored = store.findTargetByAssignmentId(wake.seat.assignment_id);
      if (stored === null || stored.host === null) return;
      closeWake(store, wake);
      return;
    }
    const target = active;

    const batch = store.queuedSeatBatch(wake.seat.assignment_id);
    if (batch === null) {
      closeWake(store, wake);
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
    if (route.mode === 'unavailable') {
      persistRoute(store, wake, route);
      releaseWakeSlot(store, wake);
      if (wake.state === 'pending' || wake.state === 'held') transitionWake(store, wake, 'unavailable');
      return;
    }

    const nowMs = now();
    if (wake.retry_at !== null && wake.retry_at > nowMs) {
      if (wake.state === 'pending') transitionWake(store, wake, 'held');
      return;
    }

    const occupied = store.findSlot(wake.seat.assignment_id, wake.seat.session_id);
    if (occupied?.wake_id !== wakeId) {
      const acquired = acquireMailboxExecutionSlot(occupied, wake.seat, wake.wake_id);
      if (acquired === null) {
        persistRoute(store, wake, route);
        toHeld(store, wake);
        return;
      }
      store.writeSlot(acquired);
    }

    const seat = await checkSeat(route, target);
    if (closed) return;
    const current = observedWake(store, wake);
    if (current === null) return;
    const bound = store.findActiveTarget(current.seat.assignment_id, current.seat.session_id);
    if (bound === null || bound.host !== target.host || bound.hc_address !== target.hc_address
      || bound.native_session_id !== target.native_session_id) return;
    const latest = store.queuedSeatBatch(current.seat.assignment_id);
    if (latest === null) {
      closeWake(store, current);
      return;
    }
    const refreshed = latest.max_seq > current.seq || current.message_id !== latest.message_id
      ? store.setWakeBatch(current.wake_id, latest.message_id, latest.max_seq)
      : current;
    if (!store.wakeIsQueued(refreshed)) {
      closeWake(store, refreshed);
      return;
    }
    if (seat.kind === 'unavailable') {
      const reason = route.transport === 'command' ? 'turn_end_unobservable' : 'wake_mode_unavailable';
      toUnavailable(store, refreshed, reason);
      releaseWakeSlot(store, refreshed);
      return;
    }
    persistRoute(store, refreshed, route);
    if (seat.kind === 'blocked') {
      toHeld(store, refreshed);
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
      const target = storedObserveTarget(wake);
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
    for (const slot of streams.values()) slot.delay = streamReconnectBaseMs;
    if (item.type === 'snapshot' || item.type === 'missed') {
      applySnapshot(item.terminals);
      return;
    }
    const target = store.listWakes().some(wake =>
      wake.state !== 'closed' && storedObserveTarget(wake)?.hc_address === item.terminal);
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
      slot.delay = Math.min(streamReconnectCapMs, slot.delay * 2);
      scheduleStreamConnect(repositoryId, slot, slot.delay);
      return;
    }
    slot.stream = stream;
    const onDone = (): void => {
      if (slot.stream !== stream) return;
      slot.stream = null;
      if (closed) return;
      slot.delay = Math.min(streamReconnectCapMs, slot.delay * 2);
      scheduleStreamConnect(repositoryId, slot, slot.delay);
    };
    stream.done.then(onDone, onDone);
  };

  const syncStreams = (wakes: readonly MailboxWakeRecord[]): void => {
    for (const wake of wakes) {
      if (wake.state === 'closed' || wake.state === 'unavailable') continue;
      if (wake.seat.role === 'orchestrator' && (wake.submission === 'not_attempted' || wake.submission === 'failed')) continue;
      const target = storedObserveTarget(wake);
      if (target === null || target.hc_address === null) continue;
      if (streams.has(wake.seat.repository_id)) continue;
      const slot: StreamSlot = { stream: null, reconnectTimer: null, delay: streamReconnectBaseMs };
      streams.set(wake.seat.repository_id, slot);
      connectStream(wake.seat.repository_id, slot);
    }
  };

  const armNext = (errorDelayMs?: number): void => {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (closed) return;
    const nowMs = now();
    let due = Number.POSITIVE_INFINITY;
    try {
      for (const wake of store.listWakes()) {
        if (wake.state === 'closed') continue;
        if (wake.state === 'sent') {
          if (store.findSlotByWake(wake.wake_id) !== null) due = Math.min(due, nowMs + submittedBackupMs);
          continue;
        }
        if (wake.state === 'unavailable') due = Math.min(due, nowMs + submittedBackupMs);
        else if (wake.retry_at !== null) due = Math.min(due, wake.retry_at);
        else if (wake.submission === 'submitted' || wake.submission === 'submitting' || wake.submission === 'unknown') {
          due = Math.min(due, nowMs + submittedBackupMs);
        } else due = Math.min(due, nowMs + heldBackupMs);
      }
    } catch (error) {
      recordError(error);
      due = Math.min(due, nowMs + (errorDelayMs ?? heldBackupMs));
    }
    if (errorDelayMs !== undefined) due = Math.min(due, nowMs + errorDelayMs);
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
        try { await processWake(wake.wake_id); } catch (error) { recordError(error); }
      }
      for (const queued of store.listQueuedSeats()) {
        if (closed) return;
        if (queued.host === null) continue;
        const seatWakes = store.listWakes().filter(wake =>
          wake.seat.assignment_id === queued.seat.assignment_id);
        if (seatWakes.some(wake => wake.state === 'pending' || wake.state === 'held' || wake.state === 'unavailable')) continue;
        const lastSubmitted = store.lastSubmittedWakeSeq(queued.seat.assignment_id);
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
        try { await processWake(wake.wake_id); } catch (error) { recordError(error); }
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
    checkFailed = false;
    try {
      do {
        pendingCheck = false;
        await executeCheck();
      } while (pendingCheck && !closed);
      if (!closed) options.observeDelivery?.(store);
    } catch (error) {
      recordError(error);
    } finally {
      checking = false;
      armNext(checkFailed ? heldBackupMs : undefined);
    }
  }

  const notify = (): void => {
    if (closed || mailTimer !== null) return;
    mailTimer = setTimeout(() => {
      mailTimer = null;
      void requestCheck();
    }, mailDebounceMs);
    mailTimer.unref?.();
  };

  // A live Pi claim can still report failure. Only a restart interrupts an in-flight submission.
  for (const wake of store.listWakes()) {
    if (wake.state === 'pending' && wake.submission === 'submitting') store.setWakeSubmission(wake.wake_id, 'unknown');
  }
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
