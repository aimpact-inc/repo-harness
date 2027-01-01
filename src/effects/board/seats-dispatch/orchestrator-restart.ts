import { existsSync } from 'fs';
import { basename } from 'path';
import { AskQuestionError } from '../../../core/board/attention-inbox/ask-question';
import { SEAT_RUNTIMES, seatHostId } from '../../../core/board/seats-settings';
import { executionSlotState, type ExecutionSlotReader } from '../../../core/board/seats-dispatch/execution-slots';
import {
  decideOrchestratorRestart, orchestratorLiveHold,
  type EvidenceFlag, type OrchestratorBinding, type OrchestratorBindingRead, type OrchestratorLiveEvidence, type OrchestratorOwnerRead,
  type OrchestratorRestartDecision, type OrchestratorRestartHold, type OrchestratorRestartInput, type OrchestratorRestartLevel, type OrchestratorRestartRequest,
} from '../../../core/board/seats-dispatch/orchestrator-restart';
import {
  isSeatResetRequestExpired, missingHandoffSections, seatResetClaimPath, type SeatResetIdentity,
} from '../../../core/board/seats-dispatch/seat-reset';
import { sha256Hex } from '../../../core/evidence/sha256';
import { HerdrCoreError, hcGetAsync, hcListAsync, type HcTerminal } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';
import { readAntigravityTranscriptBytes } from '../antigravity-transcript';
import { readAskQuestionStore } from '../attention-inbox/ask-question';
import type { MailboxRelaunchReservation } from '../mailbox-store';
import { runSeatReset, SeatResetError, type SeatResetOptions, type SeatResetOutcome } from './seat-reset';
import {
  hasLiveSeatResetClaimLock, readRequest, readSeatSession, readTranscriptBytes, readValidHandoff, recordOrchestratorRestartHold, seatResetRequestState,
  writeSeatHandoff, writeSeatResetRequest, type SeatRequest, type SeatSessionRecord,
} from './seat-reset-store';

/**
 * The Supervisor supplies every port. `readBinding`, `readOwner`, `executionSlots` and `reserveRelaunch` are synchronous,
 * so that the last check, the reservation and the start of each send run in one step.
 */
export interface OrchestratorRestartPorts extends Pick<SeatResetOptions, 'resolveLaunch' | 'relaunch' | 'notify' | 'timeouts'> {
  readonly env: NodeJS.ProcessEnv;
  readonly executionSlots: ExecutionSlotReader;
  readonly readBinding: (repositoryId: string) => OrchestratorBindingRead;
  readonly readOwner: (binding: OrchestratorBinding) => OrchestratorOwnerRead;
  readonly reserveRelaunch: (assignmentId: string) => MailboxRelaunchReservation;
  /** The handoff Markdown with every `HANDOFF_SECTIONS` heading, or null when rh cannot assemble it. */
  readonly composeHandoff: (binding: OrchestratorBinding) => Promise<string | null>;
}

export type OrchestratorRestartResult =
  | { readonly status: 'held'; readonly reason: OrchestratorRestartHold | 'terminal_unavailable' | 'handoff_unavailable' | 'reset_refused' | 'restart_running' | 'supervisor_stopping' | 'supervisor_in_terminal' }
  | { readonly status: 'restarted'; readonly level: OrchestratorRestartLevel; readonly terminal: string; readonly relaunched: boolean; readonly log_errors: readonly string[] }
  | { readonly status: 'failed'; readonly level: OrchestratorRestartLevel; readonly code: string; readonly outcome: SeatResetOutcome; readonly message: string };

type Observation =
  | { readonly status: 'held'; readonly reason: Extract<OrchestratorRestartResult, { status: 'held' }>['reason'] }
  | (Exclude<OrchestratorRestartDecision, { action: 'hold' }> & {
    readonly status: 'ready'; readonly binding: OrchestratorBinding; readonly terminal: HcTerminal;
    readonly session: SeatSessionRecord; readonly request: SeatRequest | null;
  });

/** The kernel clock of a file time can lag `Date.now()` by one tick, and a handoff must be newer than its request. */
const FILE_TIME_TICK_MS = 20;

/** One per Supervisor. Each repository has one check at a time. */
export function createOrchestratorRestart(ports: OrchestratorRestartPorts) {
  const { env } = ports;
  const running = new Map<string, Promise<OrchestratorRestartResult>>();
  /** The last ended turn of a repository whose reset failed before it typed. A retry needs a later turn, so one cause gives one alert. */
  const refused = new Map<string, string>();
  const turnKey = (terminal: HcTerminal): string => `${terminal.address}:${terminal.turn}`;
  let stopping = false;

  function openQuestions(repositoryId: string): EvidenceFlag {
    try {
      return readAskQuestionStore(env).store.questions.some(question => question.repository_id === repositoryId && question.state === 'open') ? 'present' : 'none';
    } catch (error) {
      if (error instanceof AskQuestionError) return 'unknown';
      throw error;
    }
  }

  function readBinding(repositoryId: string): OrchestratorBinding | null {
    const read = ports.readBinding(repositoryId);
    return read.status === 'observed' ? read.binding : null;
  }

  function liveEvidence(repositoryId: string, terminal: HcTerminal): OrchestratorLiveEvidence {
    const binding = readBinding(repositoryId);
    return {
      repository_id: repositoryId,
      binding,
      terminal: {
        address: terminal.address, live: terminal.state === 'live', turn: terminal.turn,
        seat: terminal.labels[RH_LABEL.seat] ?? null, repository_id: terminal.labels[RH_LABEL.repository] ?? null,
        status: terminal.status?.state ?? null, status_ms: terminal.status_ms ?? null,
      },
      slot: executionSlotState(ports.executionSlots(repositoryId), repositoryId, terminal.address),
      owner: binding === null ? { status: 'unavailable', reason: 'binding_unknown' } : ports.readOwner(binding),
      open_questions: openQuestions(repositoryId),
    };
  }

  async function observe(identity: SeatResetIdentity, verifyRequester = false): Promise<Observation> {
    const { repository } = identity;
    if (stopping) return { status: 'held', reason: 'supervisor_stopping' };
    // hc puts the text of a caller inside a terminal into an envelope, so the seat would read a command as chat.
    if (env.HC_TERMINAL_ID) return { status: 'held', reason: 'supervisor_in_terminal' };
    const before = readBinding(repository);
    if (!before?.hc_address) return { status: 'held', reason: 'binding_unknown' };
    let terminal: HcTerminal;
    try {
      // The hold path never enters runSeatReset, which normally checks for an ambiguous requester.
      if (verifyRequester) {
        const seats = await hcListAsync({ [RH_LABEL.seat]: identity.seat, [RH_LABEL.repository]: repository }, { env });
        if (seats.length !== 1 || seats[0]!.address !== before.hc_address) return { status: 'held', reason: 'terminal_mismatch' };
      }
      terminal = await hcGetAsync(before.hc_address, { env });
    } catch (error) {
      if (error instanceof HerdrCoreError) return { status: 'held', reason: 'terminal_unavailable' };
      throw error;
    }
    const session = readSeatSession(identity);
    const request = session === null ? null : readRequest(identity);
    const input: OrchestratorRestartInput = {
      ...liveEvidence(repository, terminal),
      session: session === null ? null : { host: session.host, session_id: session.sessionId, transcript_bytes: transcriptBytes(session, env) },
      request: requestEvidence(identity, session, request),
    };
    const decision = decideOrchestratorRestart(input);
    if (decision.action === 'hold') return { status: 'held', reason: decision.reason };
    const binding = input.binding!;
    if (before.assignment_id !== binding.assignment_id || before.session_id !== binding.session_id) return { status: 'held', reason: 'binding_unknown' };
    const open = input.request.state === 'open' ? request : null;
    if (open && open.host !== binding.host) return { status: 'held', reason: 'session_mismatch' };
    if (decision.action === 'prepare') {
      if (!open || isSeatResetRequestExpired(Date.parse(open.requestedAt), Date.now())) return { status: 'held', reason: decision.reason };
      const foreground = basename(terminal.foreground?.argv[0] ?? '');
      if (!SEAT_RUNTIMES.some(runtime => runtime === foreground && seatHostId(runtime) === binding.host)) return { status: 'held', reason: 'terminal_mismatch' };
    }
    return { status: 'ready', ...decision, binding, terminal, session: session!, request: open };
  }

  async function restart(identity: SeatResetIdentity): Promise<OrchestratorRestartResult> {
    const ready = await observe(identity);
    if (ready.status === 'held') return ready;
    if (refused.get(identity.repository) === turnKey(ready.terminal)) return { status: 'held', reason: 'reset_refused' };
    const { request, binding, terminal } = ready;
    const handoff = request && readValidHandoff(identity, request);
    if (ready.action === 'restart' && request && handoff && !isSeatResetRequestExpired(Date.parse(request.requestedAt), Date.now())) {
      return reset(identity, ready);
    }
    const markdown = handoff?.toString('utf8') ?? await ports.composeHandoff(binding);
    if (markdown === null || missingHandoffSections(markdown).length > 0) return { status: 'held', reason: 'handoff_unavailable' };
    const current = await observe(identity, ready.action === 'prepare');
    if (current.status === 'held') return current;
    if (current.terminal.turn !== terminal.turn) return { status: 'held', reason: 'turn_running' };
    if (current.binding.assignment_id !== binding.assignment_id || current.binding.host !== binding.host || current.terminal.address !== terminal.address
      || current.binding.session_id !== binding.session_id || current.session.transcriptPath !== ready.session.transcriptPath
      || current.request?.requestedAt !== request?.requestedAt) return { status: 'held', reason: 'session_mismatch' };
    const valid = current.request && readValidHandoff(identity, current.request);
    if (current.action === 'prepare') {
      if (ready.action !== 'prepare' || !current.request) return { status: 'held', reason: current.reason };
      if (!valid) {
        writeSeatHandoff(identity, Buffer.from(markdown, 'utf8'));
        if (!readValidHandoff(identity, current.request)) return { status: 'held', reason: 'handoff_unavailable' };
      }
      recordOrchestratorRestartHold(identity, current.request.requestedAt, binding.session_id, terminal.turn);
      return { status: 'held', reason: current.reason };
    }
    if (!current.request || !valid || isSeatResetRequestExpired(Date.parse(current.request.requestedAt), Date.now())) {
      await recordHandoff(identity, current.session, valid?.toString('utf8') ?? markdown);
    }
    return reset(identity, current);
  }

  /** The reset accepts only a handoff that is newer than an open, unexpired request. */
  async function recordHandoff(identity: SeatResetIdentity, session: SeatSessionRecord, markdown: string): Promise<void> {
    const request = openRequest(identity, session);
    if (request === null || isSeatResetRequestExpired(Date.parse(request.requestedAt), Date.now())) {
      writeSeatResetRequest(identity, new Date(), {
        transcriptPath: session.transcriptPath, transcriptBytes: transcriptBytes(session, env)!, action: 'reset', host: session.host as SeatRequest['host'],
      });
      await new Promise(resolve => setTimeout(resolve, FILE_TIME_TICK_MS));
    }
    writeSeatHandoff(identity, Buffer.from(markdown, 'utf8'));
  }

  async function reset(identity: SeatResetIdentity, { level, binding, terminal, session }: Extract<Observation, { action: 'restart' }>): Promise<OrchestratorRestartResult> {
    const request = openRequest(identity, session);
    const handoff = request === null ? null : readValidHandoff(identity, request);
    if (handoff === null) return { status: 'held', reason: 'handoff_unavailable' };
    try {
      const result = await runSeatReset(identity, sha256Hex(handoff), {
        env, executionSlots: ports.executionSlots, resolveLaunch: ports.resolveLaunch, relaunch: ports.relaunch,
        notify: ports.notify, timeouts: ports.timeouts,
        supervisor: {
          terminal: terminal.address,
          turn: terminal.turn,
          reserveRelaunch: () => ports.reserveRelaunch(binding.assignment_id),
          hold: current => {
            if (stopping) return 'supervisor_stopping';
            const evidence = liveEvidence(identity.repository, current);
            // `/clear` binds a new session to the same assignment; another assignment is another seat.
            return evidence.binding?.assignment_id === binding.assignment_id ? orchestratorLiveHold(level, evidence) : 'binding_unknown';
          },
        },
      });
      return { status: 'restarted', level, terminal: result.requester, relaunched: result.relaunched, log_errors: result.logErrors };
    } catch (error) {
      if (!(error instanceof SeatResetError)) throw error;
      if (error.outcome === 'nothing_sent') refused.set(identity.repository, turnKey(terminal));
      return { status: 'failed', level, code: error.code, outcome: error.outcome, message: error.message };
    }
  }

  return {
    isQuiescent: (repositoryId:string) => !stopping && !running.has(repositoryId),
    /** A missing fact is a `held` result. A failed local write rejects. */
    async check(repositoryId: number): Promise<OrchestratorRestartResult> {
      const repository = String(repositoryId);
      if (running.has(repository)) return { status: 'held', reason: 'restart_running' };
      const run = restart({ seat: 'orchestrator', repository });
      running.set(repository, run);
      try {
        return await run;
      } finally {
        running.delete(repository);
      }
    },
    /** Types no new reset command, then waits for each run in progress. */
    async close(): Promise<void> {
      stopping = true;
      await Promise.allSettled(running.values());
    },
  };
}

/** The size of the recorded session log, or null when it cannot be read. The content is never read. */
function transcriptBytes(session: SeatSessionRecord, env: NodeJS.ProcessEnv): number | null {
  try {
    if (session.host !== 'antigravity') return readTranscriptBytes(session.transcriptPath);
    return session.sessionId === null ? null : readAntigravityTranscriptBytes(session.sessionId, session.transcriptPath, env);
  } catch {
    return null;
  }
}

function openRequest(identity: SeatResetIdentity, session: SeatSessionRecord): SeatRequest | null {
  return seatResetRequestState(identity, session.transcriptPath, session).state === 'open' ? readRequest(identity) : null;
}

function requestEvidence(identity: SeatResetIdentity, session: SeatSessionRecord | null, request: SeatRequest | null): OrchestratorRestartRequest {
  if (request === null) return { state: 'none', requested_at_ms: null };
  const { state } = seatResetRequestState(identity, session!.transcriptPath, session);
  const requested_at_ms = Date.parse(request.requestedAt);
  if (state !== 'open') return { state: 'none', requested_at_ms };
  if (hasLiveSeatResetClaimLock(identity, request.requestedAt)) return { state: 'running', requested_at_ms };
  return { state: existsSync(seatResetClaimPath(identity, request.requestedAt)) ? 'attempted' : 'open', requested_at_ms };
}
