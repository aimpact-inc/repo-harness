import { randomUUID } from 'crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { relative } from 'path';
import { SEAT_ENV, SEAT_REPOSITORY_ENV, seatResetDirectory, seatResetIdentity, type SeatResetIdentity } from '../../../core/board/seats-dispatch/seat-reset';
import { isRecord } from '../../../core/evidence/is-record';
import { publishFileByRename } from '../../atomic-append';
import { withExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { hcGet, type HcTerminal } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';
import { readSeatSession } from './seat-reset-store';

const PROTOCOL = 1;
const LOCK_WAIT_MS = 2_000;

export const OWNER_CHECK_VALUES = ['none', 'present'] as const;
export type OwnerCheck = typeof OWNER_CHECK_VALUES[number];
export type OwnerFact = OwnerCheck | 'unknown';

export type OrchestratorInputCode = 'seat_not_orchestrator' | 'terminal_unknown' | 'terminal_unavailable' | 'terminal_mismatch'
  | 'turn_not_working' | 'seat_session_unknown' | 'seat_session_mismatch' | 'input_record_missing' | 'input_record_invalid'
  | 'input_record_failed' | 'input_sequence_mismatch';

export class OrchestratorInputError extends Error {
  constructor(readonly code: OrchestratorInputCode, message: string) {
    super(message);
  }
}

interface InputCheck {
  readonly hc_address: string;
  /** The raw hc turn count when the check was made. */
  readonly working_turn: number;
  readonly pending_owner_input: OwnerFact;
  readonly open_interaction: OwnerFact;
}

interface InputRecord {
  readonly session_id: string;
  readonly sequence: number;
  /** The check of `sequence`; each submission clears it. */
  readonly check: InputCheck | null;
}

export const orchestratorInputPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/owner-input.json`;
/** Present while a submission or a check could not be recorded. The next recorded submission removes it. */
const invalidPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/owner-input.invalid`;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isFact = (value: unknown): value is OwnerFact => value === 'none' || value === 'present' || value === 'unknown';

function parseCheck(value: unknown): InputCheck | null {
  if (!isRecord(value)) return null;
  const { hc_address, working_turn, pending_owner_input, open_interaction } = value;
  return isText(hc_address) && Number.isSafeInteger(working_turn) && isFact(pending_owner_input) && isFact(open_interaction)
    ? { hc_address, working_turn: working_turn as number, pending_owner_input, open_interaction }
    : null;
}

/** The record, or null when no submission was recorded. A damaged record throws, so the count never starts again by itself. */
function readInputRecord(identity: SeatResetIdentity): InputRecord | null {
  const path = orchestratorInputPath(identity);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  const invalid = () => new OrchestratorInputError('input_record_invalid', `${path} is not a valid input record.`);
  let value: unknown;
  try {
    if (!stat.isFile()) throw invalid();
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch { throw invalid(); }
  if (!isRecord(value) || value.protocol !== PROTOCOL || !isText(value.session_id)
    || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1) throw invalid();
  const check = parseCheck(value.check);
  if (check === null && value.check !== null) throw invalid();
  return { session_id: value.session_id, sequence: value.sequence as number, check };
}

/** The record of the newest submission. It throws when there is none, or when a later event could not be recorded. */
function currentInputRecord(identity: SeatResetIdentity): InputRecord {
  const record = readInputRecord(identity);
  if (record === null) throw new OrchestratorInputError('input_record_missing', 'No submission of this seat is recorded.');
  if (existsSync(invalidPath(identity))) {
    throw new OrchestratorInputError('input_record_failed', 'A later input event of this seat was not recorded. Its next prompt records a new sequence.');
  }
  return record;
}

function writeInputRecord(identity: SeatResetIdentity, record: InputRecord): void {
  const path = orchestratorInputPath(identity);
  publishFileByRename(path, Buffer.from(`${JSON.stringify({ protocol: PROTOCOL, ...record })}\n`), `${path}.${randomUUID()}.tmp`);
}

/** The lock orders a submission against a confirmation and refuses a linked seat directory. */
function withInputLock<T>(identity: SeatResetIdentity, run: () => T): T {
  return withExclusiveDirectoryLock(realpathSync('/tmp'), relative('/tmp', `${seatResetDirectory(identity)}/owner-input.lock`), run,
    { waitTimeoutMs: LOCK_WAIT_MS, reclaimStaleOwner: true });
}

/** Make the earlier evidence unusable without the lock. Append mode truncates nothing; a full disk still allows the removal. */
function invalidateInput(identity: SeatResetIdentity): void {
  try {
    writeFileSync(invalidPath(identity), '', { flag: 'a', mode: 0o600 });
  } catch {
    rmSync(orchestratorInputPath(identity), { force: true });
  }
}

/**
 * Record one prompt submission of the orchestrator and return its sequence. It clears the earlier check. The sequence
 * continues across sessions, so a check of an earlier session or dispatch never names a newer submission.
 */
export function recordOrchestratorSubmit(identity: SeatResetIdentity, sessionId: string | null): number {
  try {
    if (sessionId === null) throw new OrchestratorInputError('seat_session_unknown', 'The prompt has no session id.');
    return withInputLock(identity, () => {
      const sequence = (readInputRecord(identity)?.sequence ?? 0) + 1;
      // Removed first: a failure that another submission reports after this point stays visible.
      rmSync(invalidPath(identity), { force: true });
      writeInputRecord(identity, { session_id: sessionId, sequence, check: null });
      return sequence;
    });
  } catch (error) {
    invalidateInput(identity);
    throw error;
  }
}

/** Clear the check after a newer check could not be made, so the older answer does not stand. */
function dropCheck(identity: SeatResetIdentity): void {
  try {
    withInputLock(identity, () => {
      const record = readInputRecord(identity);
      if (record !== null && record.check !== null) writeInputRecord(identity, { ...record, check: null });
    });
  } catch { invalidateInput(identity); }
}

export interface ConfirmOrchestratorInput {
  readonly sequence: number;
  /** An omitted check stays `unknown` and allows no early restart. */
  readonly pendingOwnerInput?: OwnerCheck;
  readonly openInteraction?: OwnerCheck;
}

const isOrchestratorTerminal = (identity: SeatResetIdentity, address: string, terminal: HcTerminal): boolean =>
  terminal.address === address && terminal.state === 'live'
  && terminal.labels[RH_LABEL.seat] === identity.seat && terminal.labels[RH_LABEL.repository] === identity.repository;

function ownWorkingTerminal(identity: SeatResetIdentity, env: NodeJS.ProcessEnv): HcTerminal {
  const address = env.HC_TERMINAL_ID;
  if (!address) throw new OrchestratorInputError('terminal_unknown', 'HC_TERMINAL_ID is not set: confirm from the orchestrator pane.');
  let terminal: HcTerminal;
  try {
    terminal = hcGet(address, { env });
  } catch (error) {
    throw new OrchestratorInputError('terminal_unavailable', `hc could not read ${address}: ${(error as Error).message}`);
  }
  if (!isOrchestratorTerminal(identity, address, terminal)) {
    throw new OrchestratorInputError('terminal_mismatch', `${address} is not the live orchestrator terminal of repository ${identity.repository}.`);
  }
  if (terminal.status?.state !== 'working') {
    throw new OrchestratorInputError('turn_not_working', `${address} reports no working turn, so the confirmation names no turn.`);
  }
  return terminal;
}

/** The orchestrator confirms that it checked its own pane for the newest submission, during the turn that is about to end. */
export function confirmOrchestratorInput(input: ConfirmOrchestratorInput, env: NodeJS.ProcessEnv = process.env): InputRecord {
  const identity = seatResetIdentity(env);
  if (identity?.seat !== 'orchestrator') {
    throw new OrchestratorInputError('seat_not_orchestrator', 'Only the orchestrator seat started with rh seats argv orchestrator --repository-id <id> confirms its input.');
  }
  try {
    const terminal = ownWorkingTerminal(identity, env);
    return withInputLock(identity, () => {
      const record = currentInputRecord(identity);
      const session = readSeatSession(identity);
      if (session === null || session.sessionId === null) {
        throw new OrchestratorInputError('seat_session_unknown', 'The SessionStart record of this seat is missing or not valid.');
      }
      if (session.sessionId !== record.session_id) {
        throw new OrchestratorInputError('seat_session_mismatch', 'The newest submission belongs to another session of this seat.');
      }
      if (record.sequence !== input.sequence) {
        throw new OrchestratorInputError('input_sequence_mismatch', `Sequence ${input.sequence} is not the newest submission. Check the pane again for sequence ${record.sequence}.`);
      }
      const checked: InputRecord = {
        ...record,
        check: {
          hc_address: terminal.address, working_turn: terminal.turn,
          pending_owner_input: input.pendingOwnerInput ?? 'unknown', open_interaction: input.openInteraction ?? 'unknown',
        },
      };
      writeInputRecord(identity, checked);
      return checked;
    });
  } catch (error) {
    if (error instanceof OrchestratorInputError && error.code !== 'terminal_unavailable') throw error;
    dropCheck(identity);
    if (error instanceof OrchestratorInputError) throw error;
    throw new OrchestratorInputError('input_record_failed', `The check was not recorded: ${(error as Error).message}`);
  }
}

/** The fields of the current orchestrator binding that the read compares. */
export interface OrchestratorInputBinding {
  readonly repository_id: string;
  readonly session_id: string;
  readonly hc_address: string | null;
}

export interface OwnerInputEvidence {
  readonly hc_address: string;
  readonly session_id: string;
  readonly latest_input_sequence: number;
  readonly check: {
    readonly input_sequence: number;
    readonly working_turn: number;
    readonly pending_owner_input: OwnerFact;
    readonly open_interaction: OwnerFact;
  } | null;
}

export type OwnerInputRead =
  | { readonly status: 'observed'; readonly evidence: OwnerInputEvidence }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * The recorded input facts of a bound orchestrator. It reads local records only and judges no turn: the core restart
 * rule compares `working_turn` with the live hc turn. A check from another terminal is no check of this binding.
 */
export function readOwner(binding: OrchestratorInputBinding): OwnerInputRead {
  const { repository_id: repository, session_id: sessionId, hc_address: hcAddress } = binding;
  const identity = seatResetIdentity({ [SEAT_ENV]: 'orchestrator', [SEAT_REPOSITORY_ENV]: repository });
  if (identity === null) return { status: 'unavailable', reason: 'seat_not_orchestrator' };
  if (hcAddress === null) return { status: 'unavailable', reason: 'terminal_unknown' };
  let record: InputRecord;
  try {
    record = currentInputRecord(identity);
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof OrchestratorInputError ? error.code : 'input_record_invalid' };
  }
  const session = readSeatSession(identity);
  if (session === null) return { status: 'unavailable', reason: 'seat_session_unknown' };
  if (session.sessionId !== sessionId || record.session_id !== sessionId) return { status: 'unavailable', reason: 'seat_session_mismatch' };
  const { sequence, check } = record;
  return {
    status: 'observed',
    evidence: {
      hc_address: hcAddress, session_id: sessionId, latest_input_sequence: sequence,
      check: check === null || check.hc_address !== hcAddress ? null : {
        input_sequence: sequence, working_turn: check.working_turn,
        pending_owner_input: check.pending_owner_input, open_interaction: check.open_interaction,
      },
    },
  };
}

/** Durable owner-input evidence only. No terminal probe or exit proof is inferred. */
export function readLegacyOwnerCutover(binding:OrchestratorInputBinding):{state:'absent'}|{state:'cleared';record:InputRecord}|null {
  const identity=seatResetIdentity({[SEAT_ENV]:'orchestrator',[SEAT_REPOSITORY_ENV]:binding.repository_id});
  if(!identity)return null;
  try{
    if(lstatSync(invalidPath(identity),{throwIfNoEntry:false})!==undefined)return null;
    const record=readInputRecord(identity);
    if(!record)return {state:'absent'};
    if(record.session_id!==binding.session_id||binding.hc_address===null||record.check?.hc_address!==binding.hc_address
      ||record.check.pending_owner_input!=='none'||record.check.open_interaction!=='none')return null;
    return {state:'cleared',record};
  }catch{return null;}
}

/** Keep the existing owner-input writer lock through the cutover transaction. */
export function withLegacyOwnerInputSnapshot<T>(repositoryId:string,read:()=>T):T {
  const identity=seatResetIdentity({[SEAT_ENV]:'orchestrator',[SEAT_REPOSITORY_ENV]:repositoryId});
  if(!identity)throw new Error('legacy_owner_input_scope_invalid');
  return withInputLock(identity,read);
}
