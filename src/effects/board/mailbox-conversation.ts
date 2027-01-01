import { basename } from 'node:path';
import { sameMailboxSeatBinding } from '../../core/board/mailbox';
import type { MailboxHost } from '../../core/board/mailbox-wake';
import { isWorkerSeat, SEAT_RUNTIMES, seatHostId, type SeatRuntime, type WorkerSeatId } from '../../core/board/seats-settings';
import { hcGetAsync, hcListAsync, type HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import { createConcurrencyLimiter } from './collect-gh';
import type { MailboxAssignmentTarget, MailboxStore } from './mailbox-store';
import { observeTerminal } from './mailbox-wake-adapter';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { recordVerifiedWorkerStart } from './board-snapshot/lifecycle-index';

// A binding can still hold its launch placeholder. Session references must be opaque IDs, never paths.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** The app id that each host reports to hc. */
const HOST_APP: Readonly<Record<MailboxHost, string>> = {
  claude: 'claude-code', codex: 'codex', pi: 'pi', antigravity: 'antigravity',
};

/**
 * The bound host runs in the seat terminal now. The seat launcher leaves a login shell in the pane after the host
 * exits, and the labels, the last status and the mailbox assignment all outlive it. Only the foreground shows the exit.
 */
export function isConversationTerminal(target: MailboxAssignmentTarget, terminal: HcTerminal): boolean {
  return target.host !== null && terminal.status?.app === HOST_APP[target.host] && runsSeatHost(target, terminal);
}

/** The labelled seat pane runs a host executable of the bound runtime in the foreground. */
function runsSeatHost({ seat, host, hc_address }: MailboxAssignmentTarget, terminal: HcTerminal): boolean {
  if (host === null || hc_address === null) return false;
  const { labels, foreground } = terminal;
  const { live, matched } = observeTerminal(seat, hc_address, terminal);
  if (!live || !matched || labels[RH_LABEL.role] || labels[RH_LABEL.service]) return false;
  // The launcher binds a worker that has both an issue and a PR to the issue thread. An orchestrator keeps its one
  // thread, and its issue and PR labels only describe the launch.
  const seated = seat.role === 'orchestrator' || (seat.role === 'worker' && isWorkerSeat(labels[RH_LABEL.seat]!)
    && (seat.thread_id.startsWith('issue:') || !labels[RH_LABEL.issue]));
  const runtime = basename(foreground?.argv[0] ?? '');
  return seated && SEAT_RUNTIMES.some(id => id === runtime && seatHostId(id) === host);
}

export interface WorkerForegroundObservation {
  /** Ephemeral exact pin identity, never included in the event. */
  readonly binding: string;
  readonly seat: WorkerSeatId;
  readonly runtime: SeatRuntime;
  readonly issue: number | null;
  readonly pr: number | null;
  readonly at: string;
}

const numberLabel = (raw: string | undefined): number | null =>
  raw !== undefined && /^[1-9]\d*$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;

/** Same bounded terminal read that proves the pinned foreground; no second hardware probe. */
function workerObservation(target: MailboxAssignmentTarget, terminal: HcTerminal): WorkerForegroundObservation | null {
  if (target.seat.role !== 'worker' || target.seat.session_id.startsWith('launch:') || !SESSION_ID.test(target.seat.session_id)
    || target.native_session_id !== target.seat.session_id || !runsSeatHost(target, terminal)) return null;
  const seat = terminal.labels[RH_LABEL.seat];
  const runtime = SEAT_RUNTIMES.find(id => id === basename(terminal.foreground?.argv[0] ?? ''));
  if (seat === undefined || !isWorkerSeat(seat) || runtime === undefined) return null;
  const issue = numberLabel(terminal.labels[RH_LABEL.issue]);
  const pr = numberLabel(terminal.labels[RH_LABEL.pr]);
  if (issue === null && pr === null) return null;
  return { binding:sha256Prefixed(pinKey(target)), seat, runtime, issue, pr, at: new Date().toISOString() };
}

/** This helper receives the original launch placeholder and the actual bound
 * target. The caller is solely the authenticated first-startup bind route.
 * An exact current assignment and observed pane are rechecked after the await. */
export function recordBoundWorkerStart(
  store: MailboxStore, launch: MailboxAssignmentTarget, bound: MailboxAssignmentTarget,
  observation: WorkerForegroundObservation | null, env: NodeJS.ProcessEnv,
): 'recorded' | 'existing' | 'unknown' {
  if (observation === null || launch.seat.role !== 'worker' || !launch.seat.session_id.startsWith('launch:')
    || bound.seat.session_id.startsWith('launch:') || launch.seat.assignment_id !== bound.seat.assignment_id
    || launch.seat.repository_id !== bound.seat.repository_id || launch.seat.thread_id !== bound.seat.thread_id
    || launch.hc_address === null || launch.hc_address !== bound.hc_address
    || launch.host !== null && launch.host !== bound.host || bound.host !== seatHostId(observation.runtime)
    || bound.native_session_id !== bound.seat.session_id || observation.binding !== sha256Prefixed(pinKey(bound))) return 'unknown';
  const rows = store.listActiveTargetsAtAddress(bound.hc_address);
  const current = rows[0];
  if (rows.length !== 1 || !current || pinKey(current) !== pinKey(bound) || store.isRelaunchReserved(bound.seat.assignment_id)) return 'unknown';
  const repositoryId = numberLabel(bound.seat.repository_id);
  const issueMatch = /^issue:([1-9]\d*)(?::|$)/u.exec(bound.seat.thread_id);
  const prMatch = /^pr:([1-9]\d*)$/u.exec(bound.seat.thread_id);
  if (repositoryId === null || (issueMatch ? numberLabel(issueMatch[1]) === null || numberLabel(issueMatch[1]) !== observation.issue : !prMatch || numberLabel(prMatch[1]) !== observation.pr)) return 'unknown';
  return recordVerifiedWorkerStart(repositoryId,{
    kind:'seat.lifecycle',phase:'started',seat:observation.seat,terminal:null,
    issues:issueMatch && observation.issue !== null ? [observation.issue] : [],
    pr:observation.pr,model:null,duration_ms:null,transcript_path:null,
    start_receipt:{id:sha256Prefixed('worker-start:' + launch.seat.assignment_id),runtime:observation.runtime},
  },env,new Date(observation.at));
}

const pinKey = ({ seat, host, native_session_id, hc_address }: MailboxAssignmentTarget) =>
  JSON.stringify([seat.assignment_id, seat.session_id, host, native_session_id, hc_address]);

/**
 * A pane outlives its host, and the user can start an unrelated host in the leftover login shell. That host has no
 * binding key and cannot bind. So the foreground process that a seat had when it bound its session is the only host
 * of that binding. The pins live in this process: after a Supervisor restart a seat shows no conversation until it
 * binds again.
 */
function createHostPins(env: NodeJS.ProcessEnv) {
  const pins = new Map<string, { readonly key: string; readonly pid: number | null }>();
  return {
    async record(target: MailboxAssignmentTarget): Promise<WorkerForegroundObservation | null> {
      const pin = { key: pinKey(target), pid: null as number | null };
      // A later bind replaces this entry, so a slow read for an earlier bind cannot overwrite it.
      pins.set(target.seat.assignment_id, pin);
      if (target.hc_address === null) return null;
      try {
        // The hook waits for this read, so a stalled hc costs a bind at most this long.
        const terminal = await hcGetAsync(target.hc_address, { env, timeoutMs: 1500 });
        if (pins.get(target.seat.assignment_id) === pin && runsSeatHost(target, terminal) && terminal.foreground) {
          pins.set(target.seat.assignment_id, { ...pin, pid: terminal.foreground.pid });
          return workerObservation(target, terminal);
        }
      } catch {
        // No pin: the binding shows no conversation.
      }
      return null;
    },
    matches(target: MailboxAssignmentTarget, pid: number | undefined): boolean {
      const pin = pins.get(target.seat.assignment_id);
      return pin !== undefined && pin.pid !== null && pin.key === pinKey(target) && pin.pid === pid;
    },
  };
}

export function createConversationReader(store: MailboxStore, env: NodeJS.ProcessEnv) {
  const probe = createConcurrencyLimiter(4);
  const pins = createHostPins(env);
  const read = async (repositoryId: string, feedbackOnly: boolean, signal: AbortSignal): Promise<MailboxAssignmentTarget[]> => {
    // Active rows survive a pane exit. Start with the live terminals of this repository, never all historical rows.
    const terminals = await hcListAsync({
      [RH_LABEL.repository]: repositoryId,
      ...(feedbackOnly ? { [RH_LABEL.seat]: 'orchestrator' } : {}),
    }, { env, signal });
    signal.throwIfAborted();
    const targets = await Promise.all(terminals.map(({ address, state }) => probe(async () => {
      signal.throwIfAborted();
      if (state !== 'live') return null;
      const rows = store.listActiveTargetsAtAddress(address);
      const target = rows[0];
      if (rows.length !== 1 || !target || target.seat.repository_id !== repositoryId
        || (target.seat.role !== 'orchestrator' && (feedbackOnly || target.seat.role !== 'worker'))
        || !target.host || !target.native_session_id || !SESSION_ID.test(target.native_session_id)
        || !SESSION_ID.test(target.seat.session_id)) return null;
      const terminal = await hcGetAsync(address, { env, signal });
      return isConversationTerminal(target, terminal) && pins.matches(target, terminal.foreground?.pid) ? target : null;
    })));
    signal.throwIfAborted();
    // A pane can acquire a second assignment, or a clear can replace the session under the same assignment.
    return targets.flatMap(target => {
      if (!target?.hc_address) return [];
      const rows = store.listActiveTargetsAtAddress(target.hc_address);
      const current = rows[0];
      if (rows.length !== 1 || !current || !sameMailboxSeatBinding(target.seat, current.seat)
        || target.host !== current.host || target.hc_address !== current.hc_address
        || target.native_session_id !== current.native_session_id) return [];
      // Explicit sends check the reservation at admission, after message deduplication.
      return feedbackOnly || !store.isRelaunchReserved(current.seat.assignment_id) ? [current] : [];
    });
  };
  /** Call after a seat binds or rebinds its session, while its host is in the foreground. */
  const bound = (target: MailboxAssignmentTarget): Promise<WorkerForegroundObservation | null> => pins.record(target);
  // The native viewer already sampled this foreground. Renew against the
  // original bind without launching hc list/get for each paint.
  function terminal(repositoryId: string, address: string, pid: number, role: 'worker' | 'orchestrator'): MailboxAssignmentTarget[] {
    const rows = store.listActiveTargetsAtAddress(address);
    const current = rows[0];
    return rows.length === 1 && current?.seat.role === role && current.seat.repository_id === repositoryId
      && pins.matches(current, pid) && !store.isRelaunchReserved(current.seat.assignment_id) ? [current] : [];
  }
  return Object.assign(read, { bound, terminal });
}

export type ConversationReader = ReturnType<typeof createConversationReader>;
