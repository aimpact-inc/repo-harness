import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { basename, relative } from 'path';
import { executionSlotState, type ExecutionSlotReader } from '../../../core/board/seats-dispatch/execution-slots';
import { isWaitingShellForeground } from '../../../core/board/seats-dispatch/pi-seat-startup';
import {
  isSeatResetRequestExpired, seatExitCommand, seatHandoffPath, seatResetCommand, seatResetClaimPath, seatResetLogPath, seatResetRequestPath,
  seatResetDirectory, seatResetRelaunchPath, seatResumePrompt,
  type InteractiveResetHost, type SeatLaunchModel, type SeatResetAction, type SeatResetIdentity,
} from '../../../core/board/seats-dispatch/seat-reset';
import { seatHostId, type SeatRuntime } from '../../../core/board/seats-settings';
import { acquireExclusiveDirectoryLock, ExclusiveLockContentionError } from '../../locking/exclusive-directory-lock';
import { HerdrCoreError, hcGet, hcList, hcSendToVerifiedAsync, type HcTerminal, type HerdrCoreOptions } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';
import type { MailboxRelaunchReservation } from '../mailbox-store';
import { readNotifyConfig } from '../../terminal/notify-read';
import {
  confirmSeatResetAck, handoffProblem, newResetSession, readRequest, readSeatSession, seatResetRequestState,
  type SeatRequest, type SeatResetSessionStartedRecord, type SeatSessionRecord,
} from './seat-reset-store';

export {
  ackSeatReset, readSeatResetAck, readSeatResetSessionStarted, readSeatSession, readTranscriptBytes, recordSeatResetSessionStarted,
  recordSeatSession, SeatResetAckError, seatResetRequestState, writeSeatHandoff, writeSeatResetRequest,
  type AckSeatResetResult, type SeatResetAckCode, type SeatResetAckRecord,
  type SeatResetRequestRecord, type SeatResetSessionStartedRecord, type SeatSessionRecord,
} from './seat-reset-store';

/** `nothing_sent`: the seat got no command. `uncertain`: the seat may already be cleared, or got part of a command. */
export type SeatResetOutcome = 'nothing_sent' | 'uncertain';

export type SeatResetCode = 'handoff_missing' | 'request_missing' | 'handoff_stale' | 'handoff_sha256_mismatch'
  | 'handoff_sections_missing' | 'already_claimed' | 'claim_failed' | 'requester_not_found' | 'requester_busy'
  | 'hc_failed' | 'requester_status_untracked' | 'requester_exited' | 'resume_not_sent' | 'request_invalid' | 'request_expired' | 'request_closed'
  | 'requester_held' | 'seat_reset_runtime_unsupported' | 'seat_reset_destination_unavailable' | 'seat_reset_runtime_changed' | 'seat_reset_session_unconfirmed';

const RESET_FOREGROUNDS: Readonly<Record<InteractiveResetHost, string>> = { claude: 'claude', pi: 'pi', antigravity: 'agy' };

/** True when the terminal returned to its root shell or a waiting interactive shell after the seat exited. */
function isShellReady(terminal: HcTerminal, parentPid: number, agentPid: number): boolean {
  const { foreground } = terminal;
  if (foreground === null) return false;
  if (foreground.pid === parentPid) return true;
  if (foreground.pid === agentPid) return false;
  return isWaitingShellForeground(foreground);
}

const isSettled = (state: string | undefined): boolean => state === 'idle' || state === 'done';

export class SeatResetError extends Error {
  constructor(readonly code: SeatResetCode, readonly outcome: SeatResetOutcome, message: string, readonly logErrors: readonly string[] = []) {
    super(message);
  }
}

/** The characters of a script path that one typed shell line can carry without quotes. */
const TYPABLE = /^[A-Za-z0-9/.-]+$/u;

/** hc waits for a person's draft for at most 60 s after their last key. A send with no answer by this time has an unknown outcome. */
const SUPERVISOR_SEND_MS = 90_000;

/** The hc refusals that type nothing. Any other failure, a timeout included, can follow a delivered line. */
const REFUSED_SENDS: ReadonlySet<string | undefined> = new Set(['status_mismatch', 'blocked', 'not_found', 'finished', 'invalid_params']);
const isRefusedSend = (error: unknown): boolean => error instanceof HerdrCoreError && (error.reason === 'missing' || REFUSED_SENDS.has(error.kind));

/** An error message without its final period, for use inside a sentence. */
const sentence = (error: unknown): string => (error as Error).message.replace(/\.$/u, '');

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export interface SeatResetTimeouts {
  readonly signalMs: number;
  readonly evidenceMs: number;
  readonly exitMs: number;
  readonly pollMs: number;
}

const TIMEOUTS: SeatResetTimeouts = { signalMs: 60_000, evidenceMs: 120_000, exitMs: 60_000, pollMs: 1_000 };

/** The notice port of the reset: one bot event to the configured notify channels; a failure is a result. */
export type SeatResetNotify = (env: NodeJS.ProcessEnv, event: {
  readonly repository: string | null; readonly kind: string; readonly data: Record<string, unknown>; readonly text: string;
}) => Promise<'sent' | 'failed' | 'not_configured'>;

/**
 * The launch of `rh seats argv <seat> --repository-id <id>` under the current quota: its argv and its effective
 * model and effort. `modeKnown` is false when the seat account has no fresh weekly reading, so the mode is unknown.
 */
export interface SeatRelaunch extends SeatLaunchModel {
  readonly argv: readonly string[];
  readonly runtime: SeatRuntime;
  readonly modeKnown: boolean;
}

export interface SeatResetTarget {
  readonly runtime: SeatRuntime;
  readonly model: () => Promise<SeatLaunchModel & { readonly modeKnown: boolean }>;
}

/**
 * The Supervisor as the caller of a reset. Only the daemon supplies it in process; no command maps to it. It has no
 * terminal, so it names the bound terminal and the settled turn of its decision, and `hc send` adds no envelope to its
 * text. It sends each command and the resume prompt at most once, and it never blocks the event loop on a send.
 */
export interface SupervisorResetCaller {
  readonly terminal: string;
  readonly turn: number;
  /** The reason not to type now, read again in the same synchronous step as each reset command, or null. */
  readonly hold: (terminal: HcTerminal) => string | null;
  /** Reserve the relaunch in the same synchronous step as the exit command, so the mailbox admits no mail that the new seat would not get. */
  readonly reserveRelaunch: () => MailboxRelaunchReservation;
}

export interface SeatResetOptions extends HerdrCoreOptions {
  readonly supervisor: SupervisorResetCaller;
  /** Resolve the configured runtime and, only when requested, the quota-selected model. */
  readonly resolveLaunch: (identity: SeatResetIdentity) => SeatResetTarget;
  /** Prepare the destination using normal launch checks, with startup evidence for a runtime change. */
  readonly relaunch: (identity: SeatResetIdentity, checkout: string, crossRuntime: boolean) => Promise<SeatRelaunch>;
  /** The mailbox leases. */
  readonly executionSlots: ExecutionSlotReader;
  /** Tests only: shorter waits. */
  readonly timeouts?: SeatResetTimeouts;
  /** Posts one notice. Only the peer-runtime plugin supplies it; without it every failure records `not_configured`. */
  readonly notify?: SeatResetNotify;
}

type PreparedRelaunch = { readonly runtime: SeatRuntime; readonly host: InteractiveResetHost; readonly script: string } | { readonly problem: string };

export interface SeatResetResult {
  readonly requester: string;
  readonly seat: string;
  readonly relaunched: boolean;
  /** Reset log lines that could not be written; the reset went on without them. */
  readonly logErrors: readonly string[];
}

/** The notices of one run get this much time in total at the end of the run. */
const NOTICE_SETTLE_MS = 5_000;

/**
 * The Supervisor resets the orchestrator with this. It finds the seat by its labels. A failed check types nothing. A valid
 * handoff resets the seat (`/clear` for Claude, `/new` for Pi, relaunch for Antigravity); the resume prompt goes out only
 * after the new-session signal. Nothing is sent again: a missing signal or a missing answer leaves an uncertain outcome.
 * Antigravity and a reset that changes the model or effort relaunch directly. A runtime change relaunches only with
 * destination startup evidence.
 */
export async function runSeatReset(identity: SeatResetIdentity, sha256: string, options: SeatResetOptions): Promise<SeatResetResult> {
  const run = new SeatResetRun(identity, options);
  try {
    return { ...await run.reset(sha256), logErrors: run.logErrors };
  } catch (error) {
    if (error instanceof SeatResetError) throw new SeatResetError(error.code, error.outcome, error.message, run.logErrors);
    throw error;
  } finally {
    await run.settleNotices();
  }
}

/** One reset run: the log, the notices and the reset steps. */
class SeatResetRun {
  readonly logErrors: string[] = [];
  private readonly notices: Promise<unknown>[] = [];
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeouts: SeatResetTimeouts;
  private readonly logPath: string;
  private readonly path: string;
  private request: SeatRequest | null = null;
  private requester = '';
  private requesterCheckout: string | null = null;
  private prompt = '';
  private attemptedKeys = false;
  private reservation: Extract<MailboxRelaunchReservation, { status: 'reserved' }> | null = null;

  constructor(private readonly identity: SeatResetIdentity, private readonly options: SeatResetOptions) {
    this.env = options.env ?? process.env;
    this.timeouts = options.timeouts ?? TIMEOUTS;
    this.logPath = seatResetLogPath(identity);
    this.path = seatHandoffPath(identity);
  }

  /** Appends one log entry first, then dispatches its notice without waiting. A failed write is kept for the result. */
  private record(kind: string, detail: string, extra: Record<string, unknown> = {}): void {
    const notify = this.options.notify;
    let notice: 'none' | 'dispatched' | 'not_configured' | 'config_invalid' = 'none';
    if (kind !== 'reset' && notify === undefined) notice = 'not_configured';
    else if (kind !== 'reset') {
      try { notice = readNotifyConfig(this.env) === null ? 'not_configured' : 'dispatched'; } catch { notice = 'config_invalid'; }
    }
    try {
      appendFileSync(this.logPath, `${JSON.stringify({ at: new Date().toISOString(), requested_at: this.request?.requestedAt ?? null, kind, detail, notice, ...extra })}\n`);
    } catch (error) {
      this.logErrors.push(`${kind}: ${sentence(error)}`);
    }
    if (notice !== 'dispatched' || notify === undefined) return;
    this.notices.push(notify(this.env, {
      repository: this.identity.repository, kind: 'seat.reset_failed', data: { seat: this.identity.seat, failure: kind, detail, handoff: this.path },
      text: `seat reset ${kind}: ${this.identity.seat} (${detail})`,
    }));
  }

  /** Records the failure and returns the error to throw. */
  private refuse(code: SeatResetCode, outcome: SeatResetOutcome, message: string, kind: string = code): SeatResetError {
    this.record(kind, code === kind ? message : code);
    return new SeatResetError(code, outcome, message);
  }

  async settleNotices(): Promise<void> {
    await Promise.race([Promise.allSettled(this.notices), new Promise(resolve => setTimeout(resolve, NOTICE_SETTLE_MS).unref())]);
  }

  private loadRequest(): SeatRequest {
    const request = readRequest(this.identity);
    if (request !== null) return request;
    const path = seatResetRequestPath(this.identity);
    if (!existsSync(path)) throw this.refuse('request_missing', 'nothing_sent', `${path} is missing: nothing asked for this reset.`);
    throw this.refuse('request_invalid', 'nothing_sent', `${path} has no valid time or action, so nothing was typed.`);
  }

  async reset(sha256: string): Promise<Omit<SeatResetResult, 'logErrors'>> {
    mkdirSync(seatResetDirectory(this.identity), { recursive: true, mode: 0o700 });
    try {
      this.request = this.loadRequest();
      const claim = seatResetClaimPath(this.identity, this.request.requestedAt);
      if (existsSync(claim)) throw this.alreadyClaimed();
      this.findRequester();
      this.requireResettableRequester(this.trackedRequester());
      const active = this.claim(`${claim}.active`);
      try {
        active.assertOwned();
        if (existsSync(claim)) throw this.alreadyClaimed();
        this.prompt = seatResumePrompt(this.identity, this.request.requestedAt);
        this.checkHandoff(sha256);
        this.requesterCheckout = this.settledRequester().cwd ?? null;
        return await this.resetAndResume(sha256);
      } catch (error) {
        // No later step of this run can confirm the relaunch. A cancelled or completed reservation does not change.
        this.reservation?.unconfirmed();
        throw error;
      } finally {
        active.release();
      }
    } catch (error) {
      if (error instanceof SeatResetError) throw error;
      if (!this.attemptedKeys) throw this.refuse('hc_failed', 'nothing_sent', `Reset failed before the first typed command: ${sentence(error)}.`);
      throw this.refuse('resume_not_sent', 'uncertain', `${this.requester} may have been reset: ${sentence(error)}. Send the resume prompt by hand: ${this.prompt}`);
    }
  }

  private get keyOutcome(): 'nothing_sent' | 'uncertain' {
    return this.attemptedKeys ? 'uncertain' : 'nothing_sent';
  }

  /** Starts the delivery in the same synchronous step as the call, so the checks of the caller still hold. */
  private async type(line: string, onlyIdle: boolean, exits = false): Promise<void> {
    // hc can report failure after delivering text. Keep a fence for later reset runs before the first send.
    const first = !this.attemptedKeys;
    const path = seatResetClaimPath(this.identity, this.request!.requestedAt);
    if (first) {
      try {
        closeSync(openSync(path, 'wx', 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw this.alreadyClaimed();
        throw this.refuse('claim_failed', 'nothing_sent', `${path} could not be created: ${sentence(error)}.`);
      }
      this.attemptedKeys = true;
    }
    const unclaim = () => {
      if (!first) return;
      rmSync(path);
      this.attemptedKeys = false;
    };
    const reservation = exits ? this.options.supervisor.reserveRelaunch() : null;
    if (reservation?.status === 'refused') {
      unclaim();
      throw this.refuse('requester_held', this.keyOutcome, `The mailbox did not reserve the relaunch of ${this.requester}: ${reservation.reason}.`);
    }
    this.reservation ??= reservation;
    try {
      await hcSendToVerifiedAsync(this.requester, line, { ...this.options, timeoutMs: SUPERVISOR_SEND_MS }, onlyIdle);
    } catch (error) {
      if (!isRefusedSend(error)) throw error;
      reservation?.cancel();
      if (!first) throw error;
      unclaim();
      throw this.refuse('requester_busy', 'nothing_sent', `hc refused the command for ${this.requester}: ${sentence(error)}.`);
    }
  }

  /** Every call comes before the first typed command. */
  private requireOpenRequest(session = readSeatSession(this.identity)): void {
    const request = this.request!;
    const status = seatResetRequestState(this.identity, request, session);
    if (status.state === 'open') {
      if (!isSeatResetRequestExpired(Date.parse(request.requestedAt), Date.now())) return;
      throw this.refuse('request_expired', 'nothing_sent', `The reset request of ${request.requestedAt} expired, so nothing was typed.`);
    }
    throw this.refuse('request_closed', 'nothing_sent', status.reason === 'session_started'
      ? `A session segment started after the reset request of ${request.requestedAt}, so nothing was typed.`
      : `The reset request of ${request.requestedAt} is no longer current.`);
  }

  private alreadyClaimed(): SeatResetError {
    return this.refuse('already_claimed', 'nothing_sent', `The reset request of ${this.request!.requestedAt} is already claimed by an earlier run.`);
  }

  /** Two runs of the same request share this lock until the first one finishes. */
  private claim(path: string) {
    try {
      return acquireExclusiveDirectoryLock(realpathSync('/tmp'), relative('/tmp', path), { waitTimeoutMs: 1, reclaimStaleOwner: true });
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) throw this.alreadyClaimed();
      throw this.refuse('claim_failed', 'nothing_sent', `${path} could not be claimed: ${sentence(error)}.`);
    }
  }

  private findRequester(): void {
    const { terminal } = this.options.supervisor;
    const terminals = hcList({ [RH_LABEL.seat]: this.identity.seat, [RH_LABEL.repository]: this.identity.repository }, this.options);
    if (terminals.length !== 1) {
      throw this.refuse('requester_not_found', 'nothing_sent', `${terminals.length} live terminals carry repo-harness.seat=${this.identity.seat} and repo-harness.repository=${this.identity.repository}; the reset needs exactly one.`);
    }
    this.requester = terminals[0]!.address;
    if (this.requester === terminal) return;
    throw this.refuse('requester_not_found', 'nothing_sent', `The ${this.identity.seat} seat runs in ${this.requester}, but its mailbox binding names ${terminal}.`);
  }

  private requireResettableRequester(terminal: HcTerminal): void {
    const expected = RESET_FOREGROUNDS[this.request!.host];
    const foreground = terminal.foreground?.argv[0];
    if (foreground === undefined || basename(foreground) !== expected) {
      throw this.refuse('seat_reset_runtime_unsupported', this.keyOutcome,
        `The ${this.identity.seat} reset requires a live ${expected} foreground in ${this.requester}.`);
    }
  }

  private checkHandoff(sha256: string): void {
    this.requireOpenRequest();
    const problem = handoffProblem(this.path, sha256, this.request!);
    if (problem !== null) throw this.refuse(problem.code, 'nothing_sent', problem.message);
  }

  private requireLiveRequester(terminal: HcTerminal): void {
    if (terminal.state === 'finished') {
      const recovery = this.attemptedKeys ? ` Start the seat and send: ${this.prompt}` : '';
      throw this.refuse('requester_exited', this.keyOutcome, `${this.requester} exited.${recovery}`);
    }
  }

  private trackedRequester(): HcTerminal {
    const terminal = hcGet(this.requester, this.options);
    this.requireLiveRequester(terminal);
    if (terminal.status === null) {
      throw this.refuse('requester_status_untracked', this.keyOutcome,
        `${this.requester} has untracked hc status (status: null, foreground: ${terminal.foreground?.name ?? 'unknown'}). Check the seat, then use hc keys ${this.requester} by hand or restart it with \`rh seats argv ${this.identity.seat} --repository-id ${this.identity.repository}\`.`);
    }
    return terminal;
  }

  /** The Supervisor acts only on the settled turn of its decision. */
  private settledRequester(): HcTerminal {
    const terminal = this.trackedRequester();
    if (!isSettled(terminal.status?.state) || terminal.turn !== this.options.supervisor.turn) {
      throw this.refuse('requester_busy', 'nothing_sent', `${this.requester} is not on a settled turn that the Supervisor checked.`);
    }
    return terminal;
  }

  /** The last check before a typed reset command. A wake can run a turn behind an idle pane, and the command would end it. */
  private requireUnheld(terminal: HcTerminal): void {
    this.requireFreeSlot();
    const reason = this.options.supervisor.hold(terminal);
    if (reason !== null) throw this.refuse('requester_held', this.keyOutcome, `The Supervisor holds the reset of ${this.requester}: ${reason}.`);
  }

  private requireFreeSlot(): void {
    const { repository } = this.identity;
    const slot = executionSlotState(this.options.executionSlots(repository), repository, this.requester);
    if (slot === 'free') return;
    throw this.refuse('requester_busy', this.keyOutcome, slot === 'held'
      ? `${this.requester} holds a mailbox execution slot: a wake turn has no confirmed end.`
      : `The mailbox did not report the execution slot of ${this.requester}, so a running wake turn cannot be ruled out.`);
  }

  private launchDirectory(): string {
    if (!this.requesterCheckout) throw new Error(`hc did not report the launch directory of ${this.requester}.`);
    return this.requesterCheckout;
  }

  private async poll<T>(read: () => T | null, ms: number): Promise<T | null> {
    for (const deadline = Date.now() + ms; ; await new Promise(resolve => setTimeout(resolve, this.timeouts.pollMs))) {
      const value = read();
      if (value !== null || Date.now() >= deadline) return value;
    }
  }

  private waitForSession(since: number, action: SeatResetAction | 'startup', host: InteractiveResetHost): Promise<SeatResetSessionStartedRecord | null> {
    return this.poll(() => newResetSession(this.identity, this.request!.requestedAt, since, host, action), this.timeouts.signalMs);
  }

  /** Sends the prompt unless launch already passed it; true when `ack-<ts>.json` confirms the new session segment. */
  private async promptAnswered(session: SeatResetSessionStartedRecord, sendPrompt = true): Promise<boolean> {
    if (sendPrompt) await hcSendToVerifiedAsync(this.requester, this.prompt, { ...this.options, timeoutMs: SUPERVISOR_SEND_MS });
    return await this.poll(
      () => (confirmSeatResetAck(this.identity, this.request!.requestedAt, session) !== null ? true : null),
      this.timeouts.evidenceMs,
    ) !== null;
  }

  private done(session: SeatResetSessionStartedRecord, detail: 'cleared' | 'relaunched' | 'restarted'): Omit<SeatResetResult, 'logErrors'> {
    this.record('reset', detail, { session_id: session.session_id });
    return { requester: this.requester, seat: this.identity.seat, relaunched: detail === 'relaunched' || detail === 'restarted' };
  }

  private requirePlannedRuntime(runtime: SeatRuntime): void {
    const configured = this.options.resolveLaunch(this.identity).runtime;
    if (configured === runtime) return;
    const reason = `The reset selected ${runtime}, but ${this.identity.seat} is now configured for ${configured}`;
    throw this.refuse('seat_reset_runtime_changed', this.keyOutcome, `${reason}. Run ${this.launchCommand()} to get the configured runtime's launch command.`);
  }

  private launchCommand(): string {
    return `\`rh seats argv ${this.identity.seat} --repository-id ${this.identity.repository}\``;
  }

  /** A model check can fail and still leave the current runtime available for an in-process reset. */
  private async modelChanged(target: SeatResetTarget): Promise<boolean> {
    const session = readSeatSession(this.identity);
    if (session?.model == null) return false;
    try {
      const model = await target.model();
      if (!model.modeKnown) {
        this.record('model_check_failed', 'quota_unknown: the seat account has no fresh weekly quota reading, so the seat keeps its model');
        return false;
      }
      return model.model !== session.model || model.effort !== session.effort;
    } catch (error) {
      this.record('model_check_failed', `relaunch_argv_failed: ${sentence(error)}`);
      return false;
    }
  }

  /** Types the reset command once and sends the resume prompt once. A sent line may still take effect, so nothing is sent again. */
  private async resetAndResume(sha256: string): Promise<Omit<SeatResetResult, 'logErrors'>> {
    const { host, transcriptPath } = this.request!;
    const target = this.options.resolveLaunch(this.identity);
    if (host === 'antigravity' || seatHostId(target.runtime) !== host) {
      return this.relaunch(sha256, 'relaunched', transcriptPath, target.runtime);
    }
    if (await this.modelChanged(target)) return this.relaunch(sha256, 'restarted', transcriptPath, target.runtime);
    const { since } = await this.typeResetCommand(seatResetCommand(host), sha256, target.runtime);
    const session = await this.waitForSession(since, 'reset', host);
    const failure = session === null ? 'no_signal' : await this.promptAnswered(session) ? null : 'no_evidence';
    if (failure === null) return this.done(session!, 'cleared');
    this.record('resume', failure);
    throw this.refuse('resume_not_sent', 'uncertain', failure === 'no_signal'
      ? `${this.requester} may have been reset: no new session followed ${seatResetCommand(host)}. The Supervisor sends nothing more. Check the seat.`
      : `${this.requester} was reset, but its new session did not acknowledge the resume prompt. The Supervisor sends nothing more. Check the seat.`);
  }

  /** Under the claim, check the settled turn and the request immediately before typing. */
  private async typeResetCommand(command: string, sha256: string, runtime: SeatRuntime,
    relaunch?: { readonly transcriptPath: string | null; readonly launch: PreparedRelaunch }) {
    const terminal = this.settledRequester();
    this.requireResettableRequester(terminal);
    const problem = handoffProblem(this.path, sha256, this.request!);
    if (problem !== null) throw this.refuse(problem.code, 'nothing_sent', problem.message);
    const session = readSeatSession(this.identity);
    this.requireOpenRequest(session);
    this.requirePlannedRuntime(runtime);
    let launch: (Exclude<PreparedRelaunch, { problem: string }> & { readonly parentPid: number; readonly agentPid: number }) | undefined;
    if (relaunch !== undefined) {
      const prepared = relaunch.launch;
      if ('problem' in prepared) throw this.relaunchFailed(prepared.problem, true, seatHostId(runtime) !== this.request!.host);
      if (prepared.runtime !== runtime) throw this.relaunchFailed('the prepared runtime differs from the selected runtime');
      const pids = this.requireRelaunchReady(terminal, session, relaunch.transcriptPath);
      launch = { ...prepared, ...pids };
    }
    this.requireUnheld(terminal);
    const since = Date.now();
    await this.type(command, true, relaunch !== undefined);
    return { since, launch };
  }

  private requireRelaunchReady(terminal: HcTerminal, session: SeatSessionRecord | null, transcriptPath: string | null): { readonly parentPid: number; readonly agentPid: number } {
    if (terminal.pid === null || terminal.foreground === null || terminal.foreground.pid === terminal.pid) {
      throw this.relaunchFailed('requester_has_no_parent_shell');
    }
    if (
      terminal.cwd !== this.requesterCheckout
      || (session === null ? transcriptPath !== null : session.host !== this.request!.host || (transcriptPath !== null && session.transcriptPath !== transcriptPath))
    ) {
      throw this.refuse('seat_reset_session_unconfirmed', this.keyOutcome,
        `The running ${this.identity.seat} in ${this.requester} has no matching SessionStart record for this relaunch. Check the seat and run rh seats handoff again.`);
    }
    return { parentPid: terminal.pid, agentPid: terminal.foreground.pid };
  }

  private relaunchFailed(detail: string, beforeExit = true, crossRuntime = false): SeatResetError {
    let next = '';
    if (detail === 'no_evidence') next = ' The new session started, but it did not acknowledge the resume prompt. The Supervisor sends nothing more. Check the seat.';
    else if (!beforeExit) next = ` Start it from ${this.launchCommand()} and send: ${this.prompt}`;
    else if (crossRuntime) next = ` Run ${this.launchCommand()} to get the configured runtime's launch command.`;
    this.record('relaunch_failed', detail);
    return new SeatResetError(this.attemptedKeys ? 'resume_not_sent' : 'seat_reset_destination_unavailable', this.keyOutcome,
      `The relaunch of ${this.requester} failed (${detail}).${next}`);
  }

  private async prepareRelaunch(runtime: SeatRuntime): Promise<PreparedRelaunch> {
    const crossRuntime = seatHostId(runtime) !== this.request!.host;
    if (crossRuntime && runtime !== 'claude') {
      return { problem: `${runtime} provides no pre-exit SessionStart readiness evidence` };
    }
    const script = seatResetRelaunchPath(this.identity, this.request!.requestedAt);
    if (!TYPABLE.test(script)) return { problem: 'relaunch_path_untypable' };
    try {
      const checkout = this.launchDirectory();
      const plan = await this.options.relaunch(this.identity, checkout, crossRuntime);
      if (plan.runtime === 'codex') return { problem: 'the prepared runtime has no SessionStart record' };
      const host = plan.runtime === 'agy' ? 'antigravity' : plan.runtime;
      // agy 1.5.16 fires SessionStart only on the first prompt, so pass the resume prompt via -i at launch.
      const argv = plan.runtime === 'agy' ? [...plan.argv, '-i', this.prompt] : plan.argv;
      const command = `exec ${argv.map(shellQuote).join(' ')}\n`;
      // The script runs the probed launch in the same checkout even if the parent shell has a different cwd.
      writeFileSync(script, crossRuntime ? `cd ${shellQuote(checkout)} && ${command}` : command, { mode: 0o700 });
      return { runtime: plan.runtime, host, script };
    } catch (error) {
      return { problem: `relaunch_argv_failed: ${sentence(error)}` };
    }
  }

  private async relaunch(sha256: string, detail: 'relaunched' | 'restarted', transcriptPath: string | null,
    runtime: SeatRuntime): Promise<Omit<SeatResetResult, 'logErrors'>> {
    const host = this.request!.host;
    const prepared = await this.prepareRelaunch(runtime);
    const { launch } = await this.typeResetCommand(seatExitCommand(host), sha256, runtime, { transcriptPath, launch: prepared });
    const { script, host: destination, parentPid, agentPid } = launch!;
    const shellReady = await this.poll(() => {
      const current = hcGet(this.requester, this.options);
      this.requireLiveRequester(current);
      return isShellReady(current, parentPid, agentPid) ? true : null;
    }, this.timeouts.exitMs);
    if (shellReady === null) throw this.relaunchFailed(`${RESET_FOREGROUNDS[host]}_did_not_exit`, false);
    const startedAt = Date.now();
    // hc reports no status word after the agent exits, so the waiting shell is the only condition here.
    await this.type(`sh ${script}`, false);
    const session = await this.waitForSession(startedAt, 'startup', destination);
    if (session === null) throw this.relaunchFailed('no_signal', false);
    if (!await this.promptAnswered(session, destination !== 'antigravity')) throw this.relaunchFailed('no_evidence', false);
    return this.done(session, detail);
  }
}
