import { realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { ResolvedCosignProposalV1 } from '../../core/board/acceptance-gate/cosign-proposal';
import * as review from '../../core/board/acceptance-gate/review';
import { hcStatusClass } from '../../core/board/seats-dispatch/desk';
import type { CosignObservationV1, CosignReceiptV1 } from '../../core/review/cosign';
import { readCosignAnswer } from '../../core/review/cosign-packet';
import type { HcTerminal } from '../terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../terminal/herdr-labels';
import { verifyCosignInput } from './cosign-prepare';
import {
  readCosignResult, recordCosignResult, sameCosignParent, type CosignLaunchV1, type CosignParentV1, type CosignResultState,
} from './cosign-store';
import {
  readRecordedSeatSessionEvidence, readSeatSessionEvidence, type SeatSessionEvidenceRequest, type SeatSessionEvidenceResult,
} from './seat-session-evidence';

export interface CosignReplayInput extends CosignParentV1 {
  readonly env: NodeJS.ProcessEnv;
  /** The caller verifies this worktree at the live PR head and resolves the proposal again on each read. */
  readonly worktree: string;
  readonly proposal: ResolvedCosignProposalV1;
}

export interface CosignCollectInput extends CosignReplayInput {
  readonly terminalAddress: string;
  /** A fresh hcGet of terminalAddress. */
  readonly terminal: HcTerminal;
  /** Throws unless the caller still holds its grant. It runs after the native read, before the result is written. */
  readonly authorize: () => void;
}

/** Only a verified launch with a live working turn can report progress. */
export class CosignSeatWorkingError extends Error {
  readonly code = 'seat_not_done';
  constructor() {
    super('cosign collection refused: seat_not_done');
    this.name = 'CosignSeatWorkingError';
  }
}

function refuse(reason: string): never {
  throw new Error('cosign collection refused: ' + reason);
}

function boundTerminal({ terminalAddress, terminal, worktree }: CosignCollectInput, bound: CosignLaunchV1): HcTerminal {
  const { host, request, seat, parent } = bound;
  const { labels, foreground } = terminal;
  const standalone = request.review.mode === 'standalone';
  if (!isHcAddress(terminalAddress) || terminal.address !== terminalAddress
    || labels[RH_LABEL.seat] !== seat || labels[RH_LABEL.repository] !== request.subject.repository_id
    || labels[RH_LABEL.pr] !== String(request.subject.pr) || labels[RH_LABEL.issue] !== undefined
    || labels[RH_LABEL.service] !== undefined || labels[RH_LABEL.role] !== undefined
    || labels[RH_LABEL.cosign] !== (standalone ? request.request_id : undefined)
    || labels[RH_LABEL.parent] !== (standalone ? undefined : String(parent))) refuse('terminal binding mismatch');

  if (terminal.status?.app !== (host === 'claude' ? 'claude-code' : host)
    || !foreground || basename(foreground.argv[0] ?? '') !== host
    || (foreground.name !== host && !(host === 'pi' && foreground.name === 'node'))
    || !terminal.cwd || !isAbsolute(terminal.cwd) || !isAbsolute(foreground.cwd)
    || realpathSync(foreground.cwd) !== realpathSync(worktree)) refuse('terminal host or worktree mismatch');
  return terminal;
}

function observe(
  input: CosignReplayInput,
  bound: CosignLaunchV1,
  read: (binding: Omit<SeatSessionEvidenceRequest, 'terminal'>) => SeatSessionEvidenceResult,
): CosignObservationV1 {
  const { worktree, proposal } = input;
  const { request, seat, host, launch } = bound;
  if (!sameCosignParent(input, bound)) refuse('parent mismatch');
  if (request.review.mode === 'combined' && review.parseReviewPacket(launch)?.seat !== seat) refuse('review seat mismatch');
  verifyCosignInput(worktree, request, proposal);
  const evidence = read({ worktree, host, launch });
  if (!evidence.ok) refuse(evidence.code);
  return {
    signer: { session_id: evidence.session_id, harness: evidence.host, actual_model: evidence.model },
    // Both native readers require one exact prompt in one session across all supported hosts.
    matching_prompts: 1,
    answer: readCosignAnswer(evidence.output, request.review),
  };
}

export function collectCosign(input: CosignCollectInput): CosignReceiptV1 {
  return recordCosignResult(input.env, input.proposal.subject, bound => {
    const terminal = boundTerminal(input, bound);
    return observe(input, bound, binding => {
      const evidence = readSeatSessionEvidence({ ...binding, terminal });
      if (!evidence.ok && evidence.code === 'seat_not_done' && terminal.state === 'live'
        && hcStatusClass(terminal.status?.state ?? null) === 'working') throw new CosignSeatWorkingError();
      return evidence;
    });
  }, input.authorize);
}

export function replayCosign(input: CosignReplayInput): CosignResultState {
  return readCosignResult(input.env, input.proposal.subject, (bound, session_id) =>
    observe(input, bound, binding => readRecordedSeatSessionEvidence({ ...binding, session_id })));
}
