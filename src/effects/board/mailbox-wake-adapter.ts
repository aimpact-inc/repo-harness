import { spawnSync } from 'node:child_process';
import type { MailboxSeatBinding } from '../../core/board/mailbox';
import {
  MAILBOX_WAKE_MESSAGE,
  type MailboxWakeRoute,
} from '../../core/board/mailbox-wake';
import {
  hcGet,
  hcSendOwned,
  HerdrCoreError,
  type HcTerminal,
} from '../terminal/herdr-core';
import { RH_LABEL, type HcLabels } from '../terminal/herdr-labels';

export interface WakeAdapterOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn?: WakeSpawn;
  readonly timeoutMs?: number;
}

export interface WakeSpawnResult {
  readonly status: number | null;
  readonly errorCode?: string;
}

export type WakeSpawn = (argv: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number) => WakeSpawnResult;

const WAKE_TIMEOUT_MS = 10_000;

function defaultSpawn(timeoutMs: number): WakeSpawn {
  return (argv, env) => {
    const [command, ...args] = argv;
    if (command === undefined) return { status: null, errorCode: 'ENOENT' };
    const result = spawnSync(command, args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: 'ignore',
    });
    if (result.error !== undefined) return { status: null, errorCode: (result.error as NodeJS.ErrnoException).code ?? 'spawn_failed' };
    if (result.signal !== null) return { status: null, errorCode: 'timeout' };
    return { status: result.status };
  };
}

export type WakeTargetInspection =
  | { readonly ok: true; readonly turn: number; readonly statusState: string }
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
    if (!(seatLabel === 'worker' || seatLabel.startsWith('worker-'))) return false;
    if (seat.thread_id.startsWith('issue:')) return labels[RH_LABEL.issue] === seat.thread_id.slice('issue:'.length);
    if (seat.thread_id.startsWith('pr:')) return labels[RH_LABEL.pr] === seat.thread_id.slice('pr:'.length);
    return false;
  }
  if (!(seatLabel === 'gatekeeper' || seatLabel === 'gatekeeper-light' || seatLabel === 'reviewer')) return false;
  const match = /^pr:(\d+):(.+)$/.exec(seat.thread_id);
  if (match === null) return false;
  return labels[RH_LABEL.pr] === match[1] && seatLabel === match[2];
}

function herdrFailure(error: unknown): WakeTargetInspection {
  if (!(error instanceof HerdrCoreError)) return { ok: false, kind: 'unavailable' };
  if (error.reason === 'missing') return { ok: false, kind: 'unavailable' };
  if (error.reason === 'failed' && error.kind === 'not_found') return { ok: false, kind: 'unavailable' };
  if (error.reason === 'unowned' || error.reason === 'invalid_response') return { ok: false, kind: 'mismatch' };
  return { ok: false, kind: 'busy' };
}

function inspectTerminal(seat: MailboxSeatBinding, address: string, terminal: HcTerminal): WakeTargetInspection {
  if (terminal.address !== address) return { ok: false, kind: 'mismatch' };
  if (terminal.state !== 'live') return { ok: false, kind: 'unavailable' };
  if (!seatLabelsMatch(seat, terminal.labels)) return { ok: false, kind: 'mismatch' };
  if (terminal.status?.state !== 'idle') return { ok: false, kind: 'busy' };
  return { ok: true, turn: terminal.turn, statusState: terminal.status.state };
}

/** Check the target seat labels and that its pane is live and idle before any text enters it. */
export function inspectHerdrSeat(
  seat: MailboxSeatBinding,
  address: string,
  options: WakeAdapterOptions = {},
): WakeTargetInspection {
  try {
    return inspectTerminal(seat, address, hcGet(address, { env: options.env, timeoutMs: options.timeoutMs }));
  } catch (error) {
    return herdrFailure(error);
  }
}

export interface WakeSeatObservation {
  readonly turn: number;
  readonly statusState: string | null;
  readonly matched: boolean;
  readonly live: boolean;
}

/** Read a seat pane without sending text. Absence or an unreadable pane is not an observation. */
export function observeSeatTurn(
  seat: MailboxSeatBinding,
  address: string | null,
  options: WakeAdapterOptions = {},
): WakeSeatObservation | null {
  if (address === null) return null;
  try {
    const terminal = hcGet(address, { env: options.env, timeoutMs: options.timeoutMs });
    return {
      turn: terminal.turn,
      statusState: terminal.status?.state ?? null,
      matched: terminal.address === address && seatLabelsMatch(seat, terminal.labels),
      live: terminal.state === 'live',
    };
  } catch {
    return null;
  }
}

/** Send only the wake marker into a checked pane; `hc send` itself waits out a typed draft. */
export function sendHerdrWake(address: string, options: WakeAdapterOptions = {}): WakeSubmitOutcome {
  const result = hcSendOwned(
    address,
    MAILBOX_WAKE_MESSAGE,
    { env: options.env, timeoutMs: options.timeoutMs },
    { env: options.env, timeoutMs: options.timeoutMs ?? WAKE_TIMEOUT_MS },
  );
  if (result.phase === 'sent') return { kind: 'submitted' };
  if (result.phase === 'verify_failed') {
    return result.error.reason === 'missing' ? { kind: 'unavailable' } : { kind: 'failed' };
  }
  switch (result.error.reason) {
    case 'timeout': return { kind: 'unknown' };
    case 'missing': return { kind: 'unavailable' };
    case 'invalid_response': return { kind: 'unknown' };
    case 'failed': return { kind: 'failed' };
    default: return { kind: 'failed' };
  }
}

export function runNativeWakeCommand(route: MailboxWakeRoute, options: WakeAdapterOptions = {}): WakeSubmitOutcome {
  if (route.mode !== 'native' || route.transport !== 'command' || route.argv === undefined) {
    return { kind: 'unavailable' };
  }
  const timeoutMs = options.timeoutMs ?? WAKE_TIMEOUT_MS;
  const spawn = options.spawn ?? defaultSpawn(timeoutMs);
  const result = spawn(route.argv, options.env ?? process.env, timeoutMs);
  if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES') return { kind: 'unavailable' };
  if (result.errorCode === 'timeout' || result.errorCode === 'ETIMEDOUT') return { kind: 'unknown' };
  if (result.status === 0) return { kind: 'submitted' };
  if (result.status === null) return { kind: 'unknown' };
  return { kind: 'failed' };
}
