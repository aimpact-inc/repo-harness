import { InvalidArgumentError, Option, type Command } from 'commander';
import { CosignProposalError } from '../../../core/board/acceptance-gate/cosign-proposal';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { parseIssueRef } from '../../../core/board/github-repository';
import { commentId } from '../../../core/board/protocol-comments';
import { isBusyWorkerStatus } from '../../../core/board/seats-dispatch/desk';
import type { CosignReceiptV1 } from '../../../core/review/cosign';
import { CosignLiveError, readLiveCosignProposal } from '../../../effects/board/acceptance-gate/cosign-live';
import { withReviewLock, worktreeAt } from '../../../effects/board/acceptance-gate/review';
import { agyReviewSource } from '../../../effects/board/agy-review-session';
import { collectCosign, CosignSeatWorkingError, replayCosign, type CosignReplayInput } from '../../../effects/review/cosign-collect';
import { CosignPrepareError, verifyCosignInput } from '../../../effects/review/cosign-prepare';
import { CosignStoreError, readCosignLaunch, type CosignLaunchV1 } from '../../../effects/review/cosign-store';
import { collectCombinedReview } from '../../../effects/review/review-collect';
import { ReviewPublishError, type ReviewPublishErrorCode } from '../../../effects/review/review-publish';
import { HerdrCoreError, hcGet, type HcTerminal, type HerdrCoreErrorReason } from '../../../effects/terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../../../effects/terminal/herdr-labels';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { type BoardOptions, parentNumber } from './board-snapshot';
import { registerCommandOutput } from './command-output';
import { BoardCosignError, runBoardCosign, verifyBoardCosignInitiator, type BoardCosignResultV1 } from './cosign-run';
import { CosignStartError } from './cosign-start';

export const BOARD_COSIGN_OUTPUT = {
  fields: ['pr', 'status', 'mode', 'seat', 'terminal', 'request_id', 'subject_sha256', 'review', 'seat_close'],
  max_text_lines: 1, max_bytes: 1024,
} as const;
const USAGE = 'Usage: rh board cosign --parent <n> --pr <n> --decision <same-pr-comment-url> [--collect <terminal> | --status] [--json]\n';

/** Every value is a closed code, an identifier of this repository or a short terminal address. */
export interface BoardCosignAnswerV1 {
  readonly pr: number;
  readonly status: BoardCosignResultV1['status'] | 'missing' | 'in_progress' | CosignReceiptV1['answer']['verdict'];
  readonly mode: BoardCosignResultV1['mode'] | null;
  readonly seat: CosignLaunchV1['seat'] | null;
  readonly terminal: string | null;
  readonly request_id: string | null;
  readonly subject_sha256: string | null;
  /** Combined collection reports publication separately from the cosign verdict. */
  readonly review: 'published' | ReviewPublishErrorCode | `hc_${HerdrCoreErrorReason}` | null;
  readonly seat_close: 'closed' | 'kept' | null;
}

interface Target {
  readonly repo_root: string;
  readonly parent: number;
  readonly pr: number;
  readonly decision_url: string;
}

interface Answer {
  readonly answer: BoardCosignAnswerV1;
  readonly exit: number;
}

export function renderBoardCosign(result: BoardCosignAnswerV1, json: boolean): string {
  if (json) return `${JSON.stringify(result)}\n`;
  const { pr, status, mode, seat, terminal, review, seat_close } = result;
  return [
    `PR #${pr} cosign ${status}${mode === null ? '' : ` (${mode} ${seat})`}${terminal === null ? '' : ` terminal ${terminal}`}`,
    ...(status === 'exited' || status === 'not_submitted' || status === 'launch_unknown' ? ['inspect it, do not start again'] : []),
    ...(review === null ? [] : [`review ${review}`]),
    ...(review !== null && review !== 'published' ? ['inspect the pull request before any further action'] : []),
    ...(seat_close === null ? [] : [`seat ${seat_close}`]),
  ].join('; ') + '\n';
}

function refuse(error: string, message: string): void {
  process.stderr.write(`${JSON.stringify({ ok: false, error, message })}\n`);
  process.exitCode = 1;
}

/** These classes carry closed codes. The message of any error can hold a path, a model name or comment text. */
function errorCode(error: unknown, fallback: string): string {
  if (error instanceof HerdrCoreError) return `hc_${error.reason}`;
  return error instanceof BoardCosignError || error instanceof CosignLiveError || error instanceof CosignProposalError
    || error instanceof CosignPrepareError || error instanceof CosignStoreError || error instanceof CosignStartError
    ? error.code : fallback;
}

function answered(pr: number, launch: CosignLaunchV1 | null, status: BoardCosignAnswerV1['status'],
  rest: Partial<Pick<BoardCosignAnswerV1, 'terminal' | 'review' | 'seat_close'>> = {}): BoardCosignAnswerV1 {
  return {
    pr, status, mode: launch?.request.review.mode ?? null, seat: launch?.seat ?? null, terminal: rest.terminal ?? null,
    request_id: launch?.request.request_id ?? null, subject_sha256: launch?.request.subject_sha256 ?? null,
    review: rest.review ?? null, seat_close: rest.seat_close ?? null,
  };
}

const verdictExit = (status: BoardCosignAnswerV1['status']) => status === 'COSIGNED' ? 0 : 4;

/** Resolve the proposal on the live head, then its reservation. Null when this exact proposal has no launch. */
function readReserved(target: Target, repositoryId: string, env: NodeJS.ProcessEnv): { readonly launch: CosignLaunchV1; readonly replay: CosignReplayInput } | null {
  const live = readLiveCosignProposal(target);
  if (live.repository_id !== repositoryId) throw new BoardCosignError('repository_mismatch');
  const launch = readCosignLaunch(env, live.proposal.subject);
  if (launch === null) return null;
  if (launch.parent !== target.parent) throw new BoardCosignError('parent_mismatch');
  const worktree = worktreeAt(target, live.head_ref, live.head_sha);
  if ('refusal' in worktree) throw new BoardCosignError('worktree_unverified');
  return { launch, replay: { env, parent: target.parent, worktree: worktree.path, proposal: live.proposal } };
}

function readStatus(target: Target, repositoryId: string, env: NodeJS.ProcessEnv): Answer {
  const reserved = readReserved(target, repositoryId, env);
  const result = reserved === null ? { status: 'missing' } as const : replayCosign(reserved.replay);
  // Replay checks the private input only when it has a receipt to verify.
  if (reserved && result.status === 'in_progress') verifyCosignInput(reserved.replay.worktree, reserved.launch.request, reserved.replay.proposal);
  const status = result.status === 'completed' ? result.receipt.answer.verdict : result.status;
  return { answer: answered(target.pr, reserved?.launch ?? null, status), exit: verdictExit(status) };
}

/**
 * Close the collected standalone seat through the slot-aware port. A combined seat closes after its review publishes.
 * The verdict is already recorded, so a failure here only keeps the seat. A later explicit collection can close it.
 */
function closeStandaloneSeat(host: BoardHostPortsV1, env: NodeJS.ProcessEnv, address: string, { request, launch }: CosignLaunchV1, collected: HcTerminal | null): 'closed' | 'kept' {
  try {
    // The port closes only an address that this listing bound to the repository.
    if (host.seatTerminals(request.subject.repository_id).status !== 'observed') return 'kept';
    const now = hcGet(address, { env });
    if (now.labels[RH_LABEL.cosign] !== request.request_id || now.argv?.at(-1) !== launch
      || now.state !== 'live' || isBusyWorkerStatus(now.status?.state)
      || (collected !== null && (now.pid !== collected.pid || now.turn !== collected.turn))) return 'kept';
    return host.closeTerminal(address).status === 'closed' ? 'closed' : 'kept';
  } catch {
    return 'kept';
  }
}

/** A recorded cosign says nothing about publication. Only a live, finished seat can resume the ordinary collector. */
function canResumeReview(address: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const terminal = hcGet(address, { env });
    return terminal.address === address && terminal.state === 'live' && !isBusyWorkerStatus(terminal.status?.state);
  } catch {
    return false;
  }
}

async function collect(target: Target, repositoryId: string, address: string, host: BoardHostPortsV1, env: NodeJS.ProcessEnv): Promise<Answer> {
  const result = await withReviewLock(repositoryId, async (lock): Promise<Answer> => {
    const reserved = readReserved(target, repositoryId, env);
    if (reserved === null) return { answer: answered(target.pr, null, 'missing'), exit: 4 };
    const { launch, replay } = reserved;
    const recorded = replayCosign(replay);
    lock.assertOwned();
    let collected: HcTerminal | null = null;
    let receipt: CosignReceiptV1;
    if (recorded.status === 'completed') receipt = recorded.receipt;
    else {
      collected = hcGet(address, { env });
      try {
        receipt = collectCosign({ ...replay, terminalAddress: address, terminal: collected });
      } catch (error) {
        if (recorded.status !== 'in_progress' || !(error instanceof CosignSeatWorkingError)) throw error;
        return { answer: answered(target.pr, launch, 'in_progress', { terminal: address }), exit: 4 };
      }
    }
    const { verdict } = receipt.answer;
    if (launch.request.review.mode === 'standalone') {
      const seat_close = closeStandaloneSeat(host, env, address, launch, collected);
      return { answer: answered(target.pr, launch, verdict, { terminal: address, seat_close }), exit: verdictExit(verdict) };
    }
    // The cosign is recorded. A failed publication must not hide its verdict, and the verdict must not hide the failure.
    if (recorded.status === 'completed' && !canResumeReview(address, env)) {
      return { answer: answered(target.pr, launch, verdict, { terminal: address, review: 'review_publish_unknown' }), exit: 5 };
    }
    try {
      lock.assertOwned();
      const { review } = collectCombinedReview({ repoRoot: target.repo_root, prNumber: target.pr, seat: address, env }, replay, agyReviewSource, host);
      return {
        answer: answered(target.pr, launch, verdict, { terminal: address, review: 'published', seat_close: review.seat_close.outcome }),
        exit: verdictExit(verdict),
      };
    } catch (error) {
      let review: BoardCosignAnswerV1['review'] = 'review_publish_unknown';
      let exit = 5;
      if (error instanceof ReviewPublishError) {
        review = error.code;
        // Even a failed provider read can carry a confirmed claim that needs inspection.
        if (error.posted.length === 0) exit = error.exitCode;
      } else if (error instanceof HerdrCoreError && recorded.status !== 'completed') {
        // Only the first collection can rule out an earlier publication.
        review = `hc_${error.reason}`;
        exit = 1;
      }
      return { answer: answered(target.pr, launch, verdict, { terminal: address, review, seat_close: 'kept' }), exit };
    }
  }, env);
  if (result === null) throw new BoardCosignError('review_lock_held');
  return result;
}

async function start(target: Target, host: BoardHostPortsV1, env: NodeJS.ProcessEnv): Promise<Answer> {
  const { mode, seat, terminal, request_id, subject_sha256, status } = await runBoardCosign({ ...target, env, host });
  return {
    answer: { pr: target.pr, status, mode, seat, terminal, request_id, subject_sha256, review: null, seat_close: null },
    exit: status === 'submitted' ? 0 : status === 'launch_unknown' ? 5 : 1,
  };
}

interface CosignOptions extends BoardOptions {
  readonly pr: number;
  readonly decision: string;
  readonly collect?: string;
  readonly status?: boolean;
}

async function run(command: Command, host: BoardHostPortsV1): Promise<void> {
  const { pr, decision, collect: address, status, json, ...board } = command.optsWithGlobals<CosignOptions>();
  let parent: number;
  try { parent = parentNumber(board); }
  catch { return refuse('invalid_parent', 'Pass --parent with one local issue number.'); }
  if (!decision.endsWith(`/pull/${pr}#issuecomment-${commentId(decision)}`)) {
    return refuse('invalid_decision', 'Pass --decision with the URL of one comment on the same pull request.');
  }
  const env = process.env;
  const starts = address === undefined && status !== true;
  try {
    const target: Target = { repo_root: process.cwd(), parent, pr, decision_url: decision };
    let result: Answer;
    if (starts) result = await start(target, host, env);
    else {
      const { repository_id: repositoryId } = verifyBoardCosignInitiator({ env });
      result = address === undefined ? readStatus(target, repositoryId, env) : await collect(target, repositoryId, address, host, env);
    }
    process.stdout.write(renderBoardCosign(result.answer, json === true));
    process.exitCode = result.exit;
  } catch (error) {
    if (starts) refuse(errorCode(error, 'cosign_start_refused'),
      'The cosign start was refused. Review markers or seats can exist. Read --status and inspect the pull request before any other action.');
    else refuse(errorCode(error, 'cosign_unverified'), address === undefined
      ? 'Could not verify this cosign. No verdict is reported.'
      : 'Could not complete this collection. Read --status and inspect the pull request before any other action.');
  }
}

/** Commander repeats a rejected value in its diagnostics and keeps the last of repeated flags. */
function once<T>(parse: (value: string) => T | null): (value: string, previous?: T) => T {
  return (value, previous) => {
    const parsed = previous === undefined ? parse(value) : null;
    if (parsed === null) throw new InvalidArgumentError('provide one valid value');
    return parsed;
  };
}

export function registerBoardCosign(board: Command, host: BoardHostPortsV1): void {
  declareCommandEnvironment(registerCommandOutput(board.command('cosign'), BOARD_COSIGN_OUTPUT), 'local')
    .description('Start one cosign of a proposed decision, or collect or read it (takes --parent and --json). Only the live orchestrator can run it. Exit 0 if submitted or COSIGNED, 4 if REJECTED or not finished, 5 if the outcome is unknown.')
    .requiredOption('--pr <number>', 'The open pull request of the decision', once((value) => {
      const ref = parseIssueRef(value);
      return ref?.repository === null ? ref.number : null;
    }))
    .requiredOption('--decision <url>', 'The proposal comment on the same pull request', once(value => value.length <= 256 && commentId(value) !== null ? value : null))
    .option('--collect <terminal>', 'Record the answer of the finished seat in this hc terminal', once(value => isHcAddress(value) ? value : null))
    .addOption(new Option('--status', 'Verify and print the current state. Change nothing').conflicts('collect'))
    .exitOverride().configureOutput({ outputError: (_error, write) => write(USAGE) })
    .action((_options, command: Command) => run(command, host));
}
