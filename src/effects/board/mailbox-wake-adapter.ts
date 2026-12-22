import { spawn } from 'node:child_process';
import type { MailboxSeatBinding } from '../../core/board/mailbox';
import {
  MAILBOX_WAKE_MESSAGE,
  type MailboxWakeRoute,
} from '../../core/board/mailbox-wake';
import { isBusyWorkerStatus } from '../../core/board/seats-dispatch/desk';
import { isWorkerSeat } from '../../core/board/seats-settings';
import {
  hcGetAsync,
  hcSendToVerifiedAsync,
  HerdrCoreError,
  type HcTerminal,
} from '../terminal/herdr-core';
import { RH_LABEL, cosignMailboxThread, type HcLabels } from '../terminal/herdr-labels';

export interface WakeAdapterOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

const WAKE_TIMEOUT_MS = 10_000;

export type WakeTargetInspection =
  | { readonly ok: true; readonly turn: number; readonly statusState: string | null }
  | { readonly ok: false; readonly kind: 'busy' | 'mismatch' | 'unavailable' };

export type WakeSubmitOutcome =
  | { readonly kind: 'submitted'; readonly turn?: number }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'unavailable' };

function seatLabelsMatch(seat: MailboxSeatBinding, labels: HcLabels): boolean {
  if (labels[RH_LABEL.repository] !== seat.repository_id) return false;
  const seatLabel = labels[RH_LABEL.seat];
  if (seatLabel === undefined) return false;
  if (seat.role === 'orchestrator') return seatLabel === 'orchestrator';
  if (seat.role === 'worker') {
    if (!isWorkerSeat(seatLabel)) return false;
    if (seat.thread_id.startsWith('issue:')) {
      const issue = seat.thread_id.slice('issue:'.length).split(':')[0];
      return issue !== undefined && labels[RH_LABEL.issue] === issue;
    }
    if (seat.thread_id.startsWith('pr:')) return labels[RH_LABEL.pr] === seat.thread_id.slice('pr:'.length);
    return false;
  }
  if (!(seatLabel === 'gatekeeper' || seatLabel === 'gatekeeper-light' || seatLabel === 'reviewer')) return false;
  const cosign = labels[RH_LABEL.cosign];
  if (cosign !== undefined) {
    const pr = labels[RH_LABEL.pr];
    return pr !== undefined && labels[RH_LABEL.parent] === undefined && seat.thread_id === cosignMailboxThread(pr, seatLabel, cosign);
  }
  const match = /^pr:(\d+):(.+)$/.exec(seat.thread_id);
  if (match === null) return false;
  return labels[RH_LABEL.pr] === match[1] && seatLabel === match[2];
}

function herdrFailure(error: unknown): WakeTargetInspection {
  if (!(error instanceof HerdrCoreError)) return { ok: false, kind: 'unavailable' };
  if (error.reason === 'unowned') return { ok: false, kind: 'mismatch' };
  return { ok: false, kind: 'unavailable' };
}

function inspectTerminal(seat: MailboxSeatBinding, address: string, terminal: HcTerminal): WakeTargetInspection {
  if (terminal.address !== address) return { ok: false, kind: 'mismatch' };
  if (terminal.state !== 'live') return { ok: false, kind: 'unavailable' };
  if (!seatLabelsMatch(seat, terminal.labels)) return { ok: false, kind: 'mismatch' };
  const statusState = terminal.status?.state ?? null;
  if (isBusyWorkerStatus(statusState)) return { ok: false, kind: 'busy' };
  return { ok: true, turn: terminal.turn, statusState };
}

/** Check the target seat labels and that its pane is live and idle before any text enters it. */
export async function inspectHerdrSeat(
  seat: MailboxSeatBinding,
  address: string,
  options: WakeAdapterOptions = {},
): Promise<WakeTargetInspection> {
  try {
    return inspectTerminal(seat, address, await hcGetAsync(address, { env: options.env, timeoutMs: options.timeoutMs }));
  } catch (error) {
    return herdrFailure(error);
  }
}

export interface WakeSeatObservation {
  readonly turn: number | null;
  readonly statusState: string | null;
  readonly matched: boolean;
  readonly live: boolean;
}

export function observeTerminal(
  seat: MailboxSeatBinding,
  address: string,
  terminal: HcTerminal,
): WakeSeatObservation {
  return {
    turn: terminal.turn,
    statusState: terminal.status?.state ?? null,
    matched: terminal.address === address && seatLabelsMatch(seat, terminal.labels),
    live: terminal.state === 'live',
  };
}

/** Read a seat pane without sending text or blocking the event loop. */
export async function observeSeatTurn(
  seat: MailboxSeatBinding,
  address: string | null,
  options: WakeAdapterOptions = {},
): Promise<WakeSeatObservation | null> {
  if (address === null) return null;
  try {
    const terminal = await hcGetAsync(address, { env: options.env, timeoutMs: options.timeoutMs });
    return observeTerminal(seat, address, terminal);
  } catch (error) {
    if (error instanceof HerdrCoreError && error.kind === 'not_found') {
      return { turn: null, statusState: null, matched: true, live: false };
    }
    return null;
  }
}

/** Send only the wake marker into a checked pane; `hc send` itself waits out a typed draft. */
export async function sendHerdrWake(address: string, options: WakeAdapterOptions = {}): Promise<WakeSubmitOutcome> {
  try {
    await hcSendToVerifiedAsync(address, MAILBOX_WAKE_MESSAGE, { env: options.env, timeoutMs: options.timeoutMs ?? WAKE_TIMEOUT_MS });
    return { kind: 'submitted' };
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) return { kind: 'unknown' };
    switch (error.reason) {
      case 'timeout': return { kind: 'unknown' };
      case 'missing': return { kind: 'unavailable' };
      case 'invalid_response': return { kind: 'unknown' };
      default: return { kind: 'failed' };
    }
  }
}

export function runNativeWakeCommand(route: MailboxWakeRoute, options: WakeAdapterOptions = {}): Promise<WakeSubmitOutcome> {
  if (route.mode !== 'native' || route.transport !== 'command' || route.argv === undefined) {
    return Promise.resolve({ kind: 'unavailable' });
  }
  const argv = route.argv;
  const timeoutMs = options.timeoutMs ?? WAKE_TIMEOUT_MS;
  const [command, ...args] = argv;
  if (command === undefined) return Promise.resolve({ kind: 'unavailable' });
  return new Promise<WakeSubmitOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: WakeSubmitOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { env: options.env ?? process.env, stdio: 'ignore' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      finish(code === 'ENOENT' || code === 'EACCES' ? { kind: 'unavailable' } : { kind: 'failed' });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      finish({ kind: 'unknown' });
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      finish(error.code === 'ENOENT' || error.code === 'EACCES' ? { kind: 'unavailable' } : { kind: 'failed' });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (signal !== null) finish({ kind: 'unknown' });
      else if (code === 0) finish({ kind: 'submitted' });
      else if (code === null) finish({ kind: 'unknown' });
      else finish({ kind: 'failed' });
    });
  });
}
