import { isDeepStrictEqual } from 'node:util';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { CosignProposalError } from '../../../core/board/acceptance-gate/cosign-proposal';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { parseIssueRef } from '../../../core/board/github-repository';
import { commentId } from '../../../core/board/protocol-comments';
import { isBusyWorkerStatus } from '../../../core/board/seats-dispatch/desk';
import { cosignSubjectDigest, type CosignActorV1, type CosignReceiptV1 } from '../../../core/review/cosign';
import { CosignLiveError, readLiveCosignProposal, type LiveCosignProposalV1 } from '../../../effects/board/acceptance-gate/cosign-live';
import { withReviewLock, worktreeAt } from '../../../effects/board/acceptance-gate/review';
import { agyReviewSource } from '../../../effects/board/agy-review-session';
import { mailboxClientRequestAsync } from '../../../effects/board/mailbox-client';
import {
  COSIGN_READ_EXIT, COSIGN_START_EXIT, decodeMailboxCosignReply,
  type BoardCosignAnswerV1, type BoardCosignErrorCode, type HostCosignResultV1, type MailboxCosignCaller, type MailboxCosignRequest,
} from '../../../effects/board/mailbox-cosign';
import { collectCosign, CosignSeatWorkingError, replayCosign, type CosignReplayInput } from '../../../effects/review/cosign-collect';
import { readSupervisorCosignInitiator } from '../../../effects/review/cosign-initiator';
import { CosignPrepareError, verifyCosignInput } from '../../../effects/review/cosign-prepare';
import { replayScopeCosign } from '../../../effects/review/cosign-scope';
import { CosignStoreError, readCosignLaunch, type CosignLaunchV1, type CosignResultState } from '../../../effects/review/cosign-store';
import { collectCombinedReview } from '../../../effects/review/review-collect';
import { ReviewPublishError, type ReviewPublishErrorCode } from '../../../effects/review/review-publish';
import { createGhRunner, type ReviewPublishGhRunner } from '../../../effects/review/review-publish-gh';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';
import { HerdrCoreError, hcGet, type HcTerminal, type HerdrCoreErrorReason } from '../../../effects/terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../../../effects/terminal/herdr-labels';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { type BoardOptions, parentNumber } from './board-snapshot';
import { registerCommandOutput } from './command-output';
import { BoardCosignError, runBoardCosign, verifyBoardCosignInitiator, type BoardCosignResultV1 } from './cosign-run';
import { CosignStartError } from './cosign-start';

export type { BoardCosignAnswerV1, BoardCosignErrorCode, HostCosignResultV1 } from '../../../effects/board/mailbox-cosign';

export const BOARD_COSIGN_OUTPUT = {
  fields: ['pr', 'status', 'mode', 'seat', 'terminal', 'request_id', 'subject_sha256', 'review', 'seat_close'],
  max_text_lines: 1, max_bytes: 1024,
} as const;

// Check both directions here. The board transport cannot import the review or CLI producers.
type Difference<A, B> = Exclude<A, B> | Exclude<B, A>;
type AssertNever<T extends never> = T;
type CosignCodeDrift = AssertNever<
  | Difference<(typeof BOARD_COSIGN_OUTPUT.fields)[number], keyof BoardCosignAnswerV1>
  | Difference<BoardCosignErrorCode, ReturnType<typeof errorCode>>
  | Difference<keyof typeof COSIGN_START_EXIT, BoardCosignResultV1['status']>
  | Difference<keyof typeof COSIGN_READ_EXIT, CosignReceiptV1['answer']['verdict'] | Exclude<CosignResultState['status'], 'completed'>>
  | Difference<BoardCosignAnswerV1['seat'], CosignLaunchV1['seat'] | null>
  | Difference<BoardCosignAnswerV1['review'], 'published' | ReviewPublishErrorCode | `hc_${HerdrCoreErrorReason}` | null>
>;

const USAGE = 'Usage: rh board cosign --parent <n> --pr <n> --decision <same-pr-comment-url> [--collect <terminal> | --status] [--json]\n';

interface Target {
  readonly repo_root: string;
  readonly parent: number;
  readonly pr: number;
  readonly decision_url: string;
}

type Answer = Omit<Extract<HostCosignResultV1, { kind: 'answer' }>, 'kind'>;

export interface HostCosignInput {
  readonly request: MailboxCosignRequest;
  /** The mailbox assignment that authenticated the request. No request field can name a caller. */
  readonly caller: MailboxCosignCaller;
  /** The registered checkout of the caller's repository. */
  readonly repo_root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: BoardHostPortsV1;
  /** Throws after the caller's assignment is revoked or its connection ends. */
  readonly assertCurrent: () => void;
  /** The same two conditions without a provider read, so it can precede each call of a publication. */
  readonly assertConnected: () => void;
}

/** One authenticated read or collection in the Supervisor. */
interface Operation extends Target {
  readonly repository_id: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: BoardHostPortsV1;
  /** Read the live proposal and the caller again. Throws unless both still match the request. */
  readonly current: () => LiveCosignProposalV1;
  /** Read the caller again without a provider read. The store runs it before each durable write. */
  readonly authorize: () => void;
  readonly assertConnected: () => void;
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
function errorCode(error: unknown, starts: boolean) {
  if (error instanceof HerdrCoreError) return `hc_${error.reason}` as const;
  if (error instanceof BoardCosignError || error instanceof CosignLiveError || error instanceof CosignProposalError
    || error instanceof CosignPrepareError || error instanceof CosignStoreError || error instanceof CosignStartError) return error.code;
  return starts ? 'cosign_start_refused' : 'cosign_unverified';
}

function answered(pr: number, launch: CosignLaunchV1 | null, status: BoardCosignAnswerV1['status'],
  rest: Partial<Pick<BoardCosignAnswerV1, 'terminal' | 'review' | 'seat_close'>> = {}): BoardCosignAnswerV1 {
  return {
    pr, status, mode: launch?.request.review.mode ?? null, seat: launch?.seat ?? null, terminal: rest.terminal ?? null,
    request_id: launch?.request.request_id ?? null, subject_sha256: launch?.request.subject_sha256 ?? null,
    review: rest.review ?? null, seat_close: rest.seat_close ?? null,
  };
}

/** Resolve the pinned proposal on the live head, then its reservation. Null when this exact proposal has no launch. */
function readReserved(operation: Operation): { readonly launch: CosignLaunchV1; readonly replay: CosignReplayInput } | null {
  const { env, parent } = operation;
  const { proposal, head_ref, head_sha } = operation.current();
  const launch = readCosignLaunch(env, proposal.subject);
  if (launch === null) return null;
  if (launch.parent !== parent) throw new BoardCosignError('parent_mismatch');
  const worktree = worktreeAt(operation, head_ref, head_sha);
  if ('refusal' in worktree) throw new BoardCosignError('worktree_unverified');
  return { launch, replay: { env, parent, worktree: worktree.path, proposal } };
}

function readStatus(operation: Operation): Answer {
  const reserved = readReserved(operation);
  const result = reserved === null ? { status: 'missing' } as const : replayCosign(reserved.replay);
  // Replay checks the private input only when it has a receipt to verify.
  if (reserved && result.status === 'in_progress') verifyCosignInput(reserved.replay.worktree, reserved.launch.request, reserved.replay.proposal);
  const status = result.status === 'completed' ? result.receipt.answer.verdict : result.status;
  return { answer: answered(operation.pr, reserved?.launch ?? null, status), exit: COSIGN_READ_EXIT[status] };
}

/** A review start asks this while it holds the review lock, so this read takes no lock. */
function readScope(operation: Operation): HostCosignResultV1 {
  const reserved = readReserved(operation);
  const subject_sha256 = reserved && replayScopeCosign(reserved.replay);
  return subject_sha256 ? { kind: 'scope', subject_sha256 } : { kind: 'refused', code: 'cosign_unverified' };
}

/**
 * The pane still runs the signer that this collection read: the same program, turn and foreground process.
 * A recorded retry read no signer, and the shell of a pane can outlive its signer and run another program,
 * so neither proves ownership. The pane then stays open for a person.
 */
function signerOwns(now: HcTerminal, collected: HcTerminal | null): boolean {
  return collected?.foreground != null && now.foreground?.pid === collected.foreground.pid
    && now.pid === collected.pid && now.turn === collected.turn;
}

/**
 * Close the collected standalone seat through the slot-aware port. A combined seat closes after its review publishes.
 * The verdict is already recorded, so a failure here only keeps the seat.
 */
function closeStandaloneSeat({ host, env, current, assertConnected }: Operation, address: string, { request, launch }: CosignLaunchV1, collected: HcTerminal | null): 'closed' | 'kept' {
  try {
    current();
    // The port closes only an address that this listing bound to the repository.
    if (host.seatTerminals(request.subject.repository_id).status !== 'observed') return 'kept';
    const now = hcGet(address, { env });
    if (now.labels[RH_LABEL.cosign] !== request.request_id || now.argv?.at(-1) !== launch
      || now.state !== 'live' || isBusyWorkerStatus(now.status?.state) || !signerOwns(now, collected)) return 'kept';
    assertConnected();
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

async function collect(operation: Operation, address: string): Promise<Answer> {
  const { repo_root, repository_id, pr, env, host, current, authorize, assertConnected } = operation;
  const result = await withReviewLock(repository_id, async (lock): Promise<Answer> => {
    const reserved = readReserved(operation);
    if (reserved === null) return { answer: answered(pr, null, 'missing'), exit: COSIGN_READ_EXIT.missing };
    const { launch, replay } = reserved;
    const recorded = replayCosign(replay);
    lock.assertOwned();
    let collected: HcTerminal | null = null;
    let receipt: CosignReceiptV1;
    if (recorded.status === 'completed') receipt = recorded.receipt;
    else {
      collected = hcGet(address, { env });
      try {
        receipt = collectCosign({ ...replay, terminalAddress: address, terminal: collected, authorize });
      } catch (error) {
        if (recorded.status !== 'in_progress' || !(error instanceof CosignSeatWorkingError)) throw error;
        return { answer: answered(pr, launch, 'in_progress', { terminal: address }), exit: COSIGN_READ_EXIT.in_progress };
      }
    }
    const { verdict } = receipt.answer;
    if (launch.request.review.mode === 'standalone') {
      const seat_close = closeStandaloneSeat(operation, address, launch, collected);
      return { answer: answered(pr, launch, verdict, { terminal: address, seat_close }), exit: COSIGN_READ_EXIT[verdict] };
    }
    // The cosign is recorded. A failed publication must not hide its verdict, and the verdict must not hide the failure.
    if (recorded.status === 'completed' && !canResumeReview(address, env)) {
      return { answer: answered(pr, launch, verdict, { terminal: address, review: 'review_publish_unknown' }), exit: 5 };
    }
    // A changed proposal or caller refuses here, before anything posts. The recorded cosign stays readable.
    current();
    // The review is public when its seat closes, so a later change only keeps the seat.
    const closing: BoardHostPortsV1 = { ...host, closeTerminal(terminal) {
      try { current(); } catch { return { status: 'unavailable', reason: 'caller_unverified' }; }
      try {
        if (!signerOwns(hcGet(terminal, { env }), collected)) return { status: 'unavailable', reason: 'signer_unverified' };
        assertConnected();
      } catch { return { status: 'unavailable', reason: 'signer_unverified' }; }
      return host.closeTerminal(terminal);
    } };
    const gh = createGhRunner(repo_root, env.REPO_HARNESS_GH_BIN);
    // The claim, the review and the record are separate posts. A caller that ended between two of them stops the next one.
    const ghRunner: ReviewPublishGhRunner = (args, body) => {
      assertConnected();
      return gh(args, body);
    };
    try {
      lock.assertOwned();
      const { review } = collectCombinedReview({ repoRoot: repo_root, prNumber: pr, seat: address, env, ghRunner }, replay, agyReviewSource, closing);
      return {
        answer: answered(pr, launch, verdict, { terminal: address, review: 'published', seat_close: review.seat_close.outcome }),
        exit: COSIGN_READ_EXIT[verdict],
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
      return { answer: answered(pr, launch, verdict, { terminal: address, review, seat_close: 'kept' }), exit };
    }
  }, env);
  if (result === null) throw new BoardCosignError('review_lock_held');
  return result;
}

/**
 * The one implementation of every cosign action. It runs in the Supervisor for a caller that the mailbox authenticated,
 * and it returns only closed codes: no error text, path, native session or receipt leaves it.
 */
export async function runHostCosign({ request, caller, repo_root, env, host, assertCurrent, assertConnected }: HostCosignInput): Promise<HostCosignResultV1> {
  const { parent, pr, decision_url, head_sha, subject_sha256 } = request;
  const { repository_id } = caller;
  const target: Target = { repo_root, parent, pr, decision_url };
  const verifyCaller = (): { readonly repository_id: string; readonly initiator: CosignActorV1 } => {
    try {
      assertCurrent();
      const initiator = readSupervisorCosignInitiator(caller, repo_root, env);
      // The native read takes time, and a revocation during it must stop the next effect.
      assertCurrent();
      return { repository_id, initiator };
    } catch {
      throw new BoardCosignError('caller_unverified');
    }
  };
  try {
    if (request.action === 'start') {
      // The runner checks the pinned head, the subject and the caller again inside its lock.
      const { mode, seat, terminal, request_id, subject_sha256: subject, status } = await runBoardCosign({
        ...target, env, host, verifyCaller, expectedHead: head_sha, expectedSubject: subject_sha256,
      });
      return {
        kind: 'answer', exit: COSIGN_START_EXIT[status],
        answer: { pr, status, mode, seat, terminal, request_id, subject_sha256: subject, review: null, seat_close: null },
      };
    }
    const verified = verifyCaller();
    const operation: Operation = {
      ...target, repository_id, env, host, assertConnected,
      authorize() {
        if (!isDeepStrictEqual(verifyCaller(), verified)) throw new BoardCosignError('caller_unverified');
      },
      current() {
        // The GitHub reads use the service environment of the operation.
        const live = readLiveCosignProposal(operation);
        if (live.repository_id !== repository_id) throw new BoardCosignError('repository_mismatch');
        if (live.head_sha !== head_sha || cosignSubjectDigest(live.proposal.subject) !== subject_sha256) {
          throw new CosignLiveError('pull_request_changed');
        }
        operation.authorize();
        return live;
      },
    };
    if (request.action === 'scope') return readScope(operation);
    return { kind: 'answer', ...(request.action === 'collect' ? await collect(operation, request.terminal) : readStatus(operation)) };
  } catch (error) {
    return { kind: 'refused', code: errorCode(error, request.action === 'start') };
  }
}

/** A start can open two seats and a collection can publish a review, so the mailbox default of 3 seconds is too short. */
const SERVICE_TIMEOUT_MS = 15 * 60_000;
const SERVICE_ERRORS = [
  'mailbox_daemon_unavailable', 'mailbox_client_timeout', 'mailbox_client_failed',
  'mail_caller_unbound', 'mail_scope_denied', 'mail_request_invalid', 'mail_service_error',
] as const;

/** The Supervisor gave no usable answer. Only an unreachable service or an invalid request proves that nothing ran. */
class CosignServiceError extends Error {
  constructor(readonly code: (typeof SERVICE_ERRORS)[number]) {
    super(code);
  }
  get uncertain(): boolean {
    return this.code !== 'mailbox_daemon_unavailable' && this.code !== 'mail_request_invalid';
  }
}

/** The only path of a seat to a cosign action. It has no local fallback. */
async function requestHostCosign(env: NodeJS.ProcessEnv, request: MailboxCosignRequest) {
  const key = seatMailboxKey();
  if (!key) throw new BoardCosignError('caller_unverified');
  const response = await mailboxClientRequestAsync(env, key, { op: 'board_cosign', ...request }, { timeoutMs: SERVICE_TIMEOUT_MS });
  if (!response.ok) throw new CosignServiceError(SERVICE_ERRORS.find(code => code === response.error) ?? 'mailbox_client_failed');
  const reply = decodeMailboxCosignReply(request, response.result);
  if (!reply || reply.kind === 'scope') throw new CosignServiceError('mailbox_client_failed');
  return reply;
}

interface CosignOptions extends BoardOptions {
  readonly pr: number;
  readonly decision: string;
  readonly collect?: string;
  readonly status?: boolean;
}

async function run(command: Command): Promise<void> {
  const { pr, decision, collect: address, status, json, ...board } = command.optsWithGlobals<CosignOptions>();
  let parent: number;
  try { parent = parentNumber(board); }
  catch { return refuse('invalid_parent', 'Pass --parent with one local issue number.'); }
  if (!decision.endsWith(`/pull/${pr}#issuecomment-${commentId(decision)}`)) {
    return refuse('invalid_decision', 'Pass --decision with the URL of one comment on the same pull request.');
  }
  const env = process.env;
  const starts = address === undefined && status !== true;
  const refused = (code: BoardCosignErrorCode | CosignServiceError['code']) => refuse(code, code === 'mail_request_invalid'
    ? 'The running Supervisor does not accept this request, so nothing ran. If rh was upgraded, restart rh board supervisor and repeat the command.'
    : starts
    ? 'The cosign start was refused. Review markers or seats can exist. Read --status and inspect the pull request before any other action.'
    : address === undefined ? 'Could not verify this cosign. No verdict is reported.'
      : 'Could not complete this collection. Read --status and inspect the pull request before any other action.');
  try {
    const { repository_id } = verifyBoardCosignInitiator({ env });
    const live = readLiveCosignProposal({ repo_root: process.cwd(), parent, pr, decision_url: decision });
    if (live.repository_id !== repository_id) throw new BoardCosignError('repository_mismatch');
    const pinned = {
      parent, pr, decision_url: decision, head_sha: live.head_sha, subject_sha256: cosignSubjectDigest(live.proposal.subject),
    };
    const reply = await requestHostCosign(env, address === undefined
      ? { ...pinned, action: starts ? 'start' : 'status' } : { ...pinned, action: 'collect', terminal: address });
    if (reply.kind === 'refused') return refused(reply.code);
    process.stdout.write(renderBoardCosign(reply.answer, json === true));
    process.exitCode = reply.exit;
  } catch (error) {
    const unanswered = error instanceof CosignServiceError;
    if (unanswered && error.uncertain && status !== true) {
      return refuse(error.code, 'The outcome of this request is unknown. Do not repeat it. Read --status and inspect the pull request before any other action.');
    }
    refused(unanswered ? error.code : errorCode(error, starts));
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

/** The Supervisor supplies the host ports of every action, so this registration does not use its own. */
export function registerBoardCosign(board: Command, _host: BoardHostPortsV1): void {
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
    .action((_options, command: Command) => run(command));
}
