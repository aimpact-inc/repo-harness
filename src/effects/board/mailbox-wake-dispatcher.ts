import { randomUUID } from 'node:crypto';
import {
  acquireMailboxExecutionSlot,
  canTransitionMailboxWake,
  type MailboxSeatBinding,
  type MailboxWakeState,
} from '../../core/board/mailbox';
import {
  decideLeaseRecovery,
  resolveMailboxWakeRoute,
  type MailboxWakeRoute,
  type WakeTurnEvidence,
} from '../../core/board/mailbox-wake';
import type {
  MailboxAssignmentTarget,
  MailboxStore,
  MailboxWakeRecord,
} from './mailbox-store';
import {
  inspectHerdrSeat,
  observeSeatTurn,
  runNativeWakeCommand,
  sendHerdrWake,
  type WakeAdapterOptions,
} from './mailbox-wake-adapter';

const DEFAULT_TICK_MS = 100;
const MAX_TRANSITIONS_PER_CHECK = 4;

export interface MailboxWakeDispatcherOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly tickMs?: number;
  readonly adapter?: WakeAdapterOptions;
  readonly now?: () => string;
}

export interface MailboxWakeDispatcher {
  notify(): void;
  close(): void;
  check(): void;
}

type SeatCheck =
  | { readonly kind: 'ready'; readonly baselineTurn: number | null }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'unavailable' };

function transitionWake(store: MailboxStore, wake: MailboxWakeRecord, to: MailboxWakeState): boolean {
  if (wake.state === to) return true;
  if (!canTransitionMailboxWake(wake.state, to)) return false;
  store.setWakeState(wake.wake_id, to);
  return true;
}

function persistRoute(store: MailboxStore, wake: MailboxWakeRecord, route: MailboxWakeRoute): void {
  if (wake.mode === route.mode && wake.reason === route.reason) return;
  store.setWakeMode(wake.wake_id, route.mode, route.reason);
}

function persistUnavailableRoute(store: MailboxStore, wake: MailboxWakeRecord): void {
  if (wake.mode === 'unavailable' && wake.reason === 'wake_mode_unavailable') return;
  store.setWakeMode(wake.wake_id, 'unavailable', 'wake_mode_unavailable');
}

function checkSeat(route: MailboxWakeRoute, target: MailboxAssignmentTarget, options: WakeAdapterOptions): SeatCheck {
  if (route.transport === 'herdr_send') {
    if (route.hc_address === undefined) return { kind: 'unavailable' };
    const inspected = inspectHerdrSeat(target.seat, route.hc_address, options);
    if (inspected.ok) return { kind: 'ready', baselineTurn: inspected.turn };
    return inspected.kind === 'unavailable' ? { kind: 'unavailable' } : { kind: 'blocked' };
  }
  const observed = observeSeatTurn(target.seat, target.hc_address, options);
  if (observed === null) return { kind: 'ready', baselineTurn: null };
  if (!observed.matched || !observed.live) return { kind: 'blocked' };
  if (observed.statusState !== null && observed.statusState !== 'idle') return { kind: 'blocked' };
  return { kind: 'ready', baselineTurn: observed.turn };
}

function endedTurn(stored: MailboxWakeRecord, target: MailboxAssignmentTarget, options: WakeAdapterOptions): boolean {
  if (stored.turn_base === null) return false;
  const observed = observeSeatTurn(stored.seat, target.hc_address, options);
  if (observed === null || !observed.matched || !observed.live) return false;
  if (observed.statusState !== 'done' && observed.statusState !== 'idle') return false;
  return observed.turn > stored.turn_base;
}

function observeTurnEvidence(stored: MailboxWakeRecord, target: MailboxAssignmentTarget, options: WakeAdapterOptions): WakeTurnEvidence {
  if (stored.turn_base === null) return 'unknown';
  const observed = observeSeatTurn(stored.seat, target.hc_address, options);
  if (observed === null || !observed.matched) return 'unknown';
  if (!observed.live) return 'gone';
  if (observed.turn <= stored.turn_base) return observed.statusState === 'idle' ? 'not_started' : 'unknown';
  return observed.statusState === 'done' || observed.statusState === 'idle' ? 'ended' : 'running';
}

function isOpenWake(store: MailboxStore, wake: MailboxWakeRecord): boolean {
  if (wake.state === 'pending' || wake.state === 'held' || wake.state === 'unavailable') return true;
  return store.findSlotByWake(wake.wake_id) !== null;
}

export function startMailboxWakeDispatcher(
  store: MailboxStore,
  options: MailboxWakeDispatcherOptions = {},
): MailboxWakeDispatcher {
  const adapter: WakeAdapterOptions = {
    env: options.adapter?.env ?? options.env ?? process.env,
    ...(options.adapter?.spawn === undefined ? {} : { spawn: options.adapter.spawn }),
    ...(options.adapter?.timeoutMs === undefined ? {} : { timeoutMs: options.adapter.timeoutMs }),
  };
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const now = options.now ?? (() => new Date().toISOString());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const schedule = (delay: number) => {
    if (closed) return;
    if (timer !== null) {
      if (delay > 0) return;
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      try {
        check();
      } finally {
        schedule(tickMs);
      }
    }, delay);
    timer.unref?.();
  };

  const processWake = (wakeId: string): void => {
    for (let step = 0; step < MAX_TRANSITIONS_PER_CHECK; step += 1) {
      let wake = store.findWake(wakeId);
      if (wake === null) return;
      const target = store.findActiveTarget(wake.seat.assignment_id, wake.seat.session_id);
      if (target === null || target.host === null) return;

      if (wake.state === 'sent') {
        if (wake.submission !== 'submitted' && wake.submission !== 'submitting' && wake.submission !== 'unknown') return;
        if (endedTurn(wake, target, adapter)) {
          const slot = store.findSlotByWake(wake.wake_id);
          if (slot !== null) store.deleteSlot(slot.assignment_id, slot.session_id);
        }
        return;
      }

      if (wake.state === 'pending' && (wake.submission === 'submitting' || wake.submission === 'unknown')) {
        if (wake.submission === 'submitting') {
          store.setWakeSubmission(wake.wake_id, 'unknown');
          wake = store.findWake(wakeId)!;
        }
        const evidence = decideLeaseRecovery({
          submission: 'unknown',
          turn: observeTurnEvidence(wake, target, adapter),
          session_current: true,
        });
        if (evidence.action === 'check_session_and_turn' && endedTurn(wake, target, adapter)) {
          transitionWake(store, wake, 'sent');
          const slot = store.findSlotByWake(wake.wake_id);
          if (slot !== null) store.deleteSlot(slot.assignment_id, slot.session_id);
        }
        return;
      }

      if (wake.state === 'held' || wake.state === 'unavailable') {
        const route = resolveMailboxWakeRoute({
          host: target.host,
          native_session_id: target.native_session_id,
          hc_address: target.hc_address,
        });
        if (route.mode === 'unavailable') {
          persistRoute(store, wake, route);
          if (wake.state === 'held') transitionWake(store, wake, 'unavailable');
          return;
        }
        const seat = checkSeat(route, target, adapter);
        if (seat.kind === 'unavailable') {
          persistUnavailableRoute(store, wake);
          if (wake.state === 'held') transitionWake(store, wake, 'unavailable');
          return;
        }
        if (seat.kind === 'blocked') {
          persistRoute(store, wake, route);
          if (wake.state === 'unavailable') {
            if (transitionWake(store, wake, 'pending')) {
              wake = store.findWake(wakeId)!;
              transitionWake(store, wake, 'held');
            }
          }
          return;
        }
        persistRoute(store, wake, route);
        if (seat.baselineTurn !== null) store.setWakeTurnBase(wake.wake_id, seat.baselineTurn);
        const next: MailboxWakeState = 'pending';
        if (!transitionWake(store, wake, next)) return;
        continue;
      }

      if (wake.state !== 'pending') return;
      const route = resolveMailboxWakeRoute({
        host: target.host,
        native_session_id: target.native_session_id,
        hc_address: target.hc_address,
      });
      if (route.mode === 'unavailable') {
        persistRoute(store, wake, route);
        transitionWake(store, wake, 'unavailable');
        return;
      }
      const message = store.findMessage(wake.message_id);
      if (message === null || message.state !== 'queued') return;

      const existingSlot = store.findSlotByWake(wake.wake_id);
      if (existingSlot === null) {
        const occupied = store.findSlot(wake.seat.assignment_id, wake.seat.session_id);
        const acquired = acquireMailboxExecutionSlot(occupied, wake.seat, wake.wake_id);
        if (acquired === null) {
          persistRoute(store, wake, route);
          transitionWake(store, wake, 'held');
          return;
        }
        store.writeSlot(acquired);
      }

      const seat = checkSeat(route, target, adapter);
      if (seat.kind === 'unavailable') {
        persistUnavailableRoute(store, wake);
        transitionWake(store, wake, 'unavailable');
        return;
      }
      if (seat.kind === 'blocked') {
        persistRoute(store, wake, route);
        transitionWake(store, wake, 'held');
        return;
      }
      persistRoute(store, wake, route);
      if (seat.baselineTurn !== null) store.setWakeTurnBase(wake.wake_id, seat.baselineTurn);

      if (route.transport === 'extension_send_message') return;

      store.setWakeSubmission(wake.wake_id, 'submitting');
      wake = store.findWake(wakeId)!;
      const outcome = route.transport === 'herdr_send'
        ? sendHerdrWake(route.hc_address!, adapter)
        : runNativeWakeCommand(route, adapter);
      switch (outcome.kind) {
        case 'submitted':
          store.setWakeSubmission(wake.wake_id, 'submitted');
          transitionWake(store, wake, 'sent');
          return;
        case 'failed':
          store.setWakeSubmission(wake.wake_id, 'failed');
          transitionWake(store, wake, 'held');
          return;
        case 'unknown':
          store.setWakeSubmission(wake.wake_id, 'unknown');
          return;
        case 'unavailable':
          store.setWakeSubmission(wake.wake_id, 'failed');
          persistUnavailableRoute(store, wake);
          transitionWake(store, wake, 'unavailable');
          return;
      }
    }
  };

  const check = (): void => {
    if (closed) return;
    for (const wake of store.listWakes()) processWake(wake.wake_id);
    for (const queued of store.listQueuedSeats()) {
      if (queued.host === null) continue;
      const open = store.listWakes().some(wake =>
        wake.seat.assignment_id === queued.seat.assignment_id
        && wake.seat.session_id === queued.seat.session_id
        && isOpenWake(store, wake));
      if (open) continue;
      const route = resolveMailboxWakeRoute({
        host: queued.host,
        native_session_id: queued.native_session_id,
        hc_address: queued.hc_address,
      });
      const wake = store.insertWake({
        wake_id: randomUUID(),
        message_id: queued.message_id,
        seat: queued.seat,
        state: 'pending',
        mode: route.mode,
        reason: route.reason,
        submission: 'not_attempted',
        turn_base: null,
        created_at: now(),
      });
      processWake(wake.wake_id);
    }
  };

  schedule(0);
  return {
    notify() { schedule(0); },
    close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    check,
  };
}
