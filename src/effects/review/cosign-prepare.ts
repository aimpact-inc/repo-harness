import { realpathSync } from 'node:fs';
import { posix } from 'node:path';
import type { ResolvedCosignProposalV1 } from '../../core/board/acceptance-gate/cosign-proposal';
import * as boardReview from '../../core/board/acceptance-gate/review';
import { sha256Prefixed } from '../../core/evidence/sha256';
import type { CosignRequestV1 } from '../../core/review/cosign';
import { cosignInputRelativePath, isCosignLaunch, renderCosignInput, renderCosignTask } from '../../core/review/cosign-packet';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { jsonlReviewLaunchArgv } from '../board/acceptance-gate/review';
import { ensureWorktreeInputFile, readWorktreeInputFile, type WorktreeInputFileLocation } from '../board/seats-dispatch/worktree-input-file';
import { createCosignLaunch, readCosignLaunch, type CosignLaunchV1 } from './cosign-store';

export interface PrepareCosignLaunchInput extends Omit<CosignLaunchV1, 'launch' | 'review_packet_sha256'> {
  /** Selects the home of the cosign store only. */
  readonly env: NodeJS.ProcessEnv;
  /** The root of the worktree that the caller verified for this pull request. */
  readonly worktreePath: string;
  /** A fresh live read. Its text goes to the private input file only. */
  readonly proposal: ResolvedCosignProposalV1;
  /** The seat argv without a prompt. */
  readonly seatArgv: readonly string[];
  /** Combined only: the original `reviewPacket` output, never text read back from a launch. */
  readonly reviewPacket?: string;
  /** Throws unless the caller still holds its grant. It runs before each durable write. */
  readonly authorize: () => void;
}

export interface PreparedCosignLaunch {
  /** The last element is `reservation.launch`. Submit it once, with `input.worktree` as the working directory. */
  readonly argv: readonly string[];
  readonly reservation: CosignLaunchV1;
  readonly input: { readonly worktree: string; readonly path: string; readonly relative_path: string };
}

export type CosignPrepareErrorCode = 'worktree_unverified' | 'head_mismatch' | 'prompt_mismatch' | 'seat_mismatch' | 'already_reserved' | 'input_changed';

/** Proposal text stays out of the error: callers may log it. */
export class CosignPrepareError extends Error {
  constructor(readonly code: CosignPrepareErrorCode) {
    super(`cosign prepare refused: ${code}`);
    this.name = 'CosignPrepareError';
  }
}

function inputLocation(worktreePath: string, request: CosignRequestV1): WorktreeInputFileLocation {
  return { worktreePath, subdirectory: 'review-input', filename: posix.basename(cosignInputRelativePath(request)) };
}

function worktreeAtHead(worktreePath: string, head: string): string {
  const run = gitSpawnSync(['-C', worktreePath, 'rev-parse', '--show-toplevel', 'HEAD'], {
    env: withoutRepositorySelectingGitEnv(), encoding: 'utf8',
  });
  const [root, observed] = run.error === undefined && run.status === 0 ? run.stdout.trimEnd().split(/\r?\n/u) : [];
  if (!root || !observed) throw new CosignPrepareError('worktree_unverified');
  const worktree = realpathSync.native(worktreePath);
  // The prompt names its input relative to the working directory, so a subdirectory would select another file.
  if (realpathSync.native(root) !== worktree) throw new CosignPrepareError('worktree_unverified');
  if (observed !== head) throw new CosignPrepareError('head_mismatch');
  return worktree;
}

/**
 * Write the private input, then reserve the launch. Only a returned value permits one submission.
 * The input comes first: a failed reservation leaves an unused private file, but a reservation without its input
 * would block this subject with nothing to read.
 */
export function prepareCosignLaunch(input: PrepareCosignLaunchInput): PreparedCosignLaunch {
  const { env, request, proposal, seat, host, parent, parent_repository, seatArgv, reviewPacket, authorize } = input;
  const relative_path = cosignInputRelativePath(request);
  const worktree = worktreeAtHead(input.worktreePath, request.subject.head_sha);
  const content = renderCosignInput(request, proposal);
  const task = renderCosignTask(request, reviewPacket);
  const pin = reviewPacket === undefined ? {} : { review_packet_sha256: sha256Prefixed(reviewPacket) };
  const argv = jsonlReviewLaunchArgv(seatArgv, task);
  const launch = argv.at(-1)!;
  if (!isCosignLaunch(request, launch, boardReview, reviewPacket)) throw new CosignPrepareError('prompt_mismatch');
  // Collection needs one seat in the packet, reservation and label. A light route keeps the `gatekeeper` label of its row.
  if (reviewPacket !== undefined && boardReview.parseReviewPacket(reviewPacket)?.seat !== seat) {
    throw new CosignPrepareError('seat_mismatch');
  }
  // An unreadable earlier reservation throws here. `createCosignLaunch` decides again under its lock.
  if (readCosignLaunch(env, request.subject) !== null) throw new CosignPrepareError('already_reserved');
  authorize();
  // No existing file is ours: each request has a fresh UUID.
  const path = ensureWorktreeInputFile({ ...inputLocation(worktree, request), content, harnessMarker: () => false });
  const reservation = createCosignLaunch(env, { request, seat, host, parent, parent_repository, launch, ...pin }, authorize);
  return Object.freeze({ argv, reservation, input: Object.freeze({ worktree, path, relative_path }) });
}

/** Check the input that the signer was told to read against a fresh live proposal, before accepting any evidence. */
export function verifyCosignInput(worktreePath: string, request: CosignRequestV1, liveProposal: ResolvedCosignProposalV1): void {
  const expected = renderCosignInput(request, liveProposal);
  const stored = readWorktreeInputFile(inputLocation(worktreePath, request), Buffer.byteLength(expected, 'utf8'));
  if (stored !== expected) throw new CosignPrepareError('input_changed');
}
