import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ReviewSeat } from '../../../core/board/acceptance-gate/review';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { CODEX_TRUST_DIALOG_RECORD_ID, isCodexTrustDialogRecord } from '../../../core/board/seats-dispatch/codex-seat-startup';
import { placedTerminalAddress } from '../../../core/board/seats-dispatch/pi-seat-startup';
import { isRecord } from '../../../core/evidence/is-record';
import { cosignSubjectDigest, createCosignRequest, type CosignActorV1, type CosignRequestV1 } from '../../../core/review/cosign';
import { CosignLiveError, readLiveCosignProposal } from '../../../effects/board/acceptance-gate/cosign-live';
import { planCosignSeat, type CosignSeatPlan } from '../../../effects/board/acceptance-gate/cosign-route';
import {
  readReviewSeatPool, runReview, withReviewLock, worktreeAt,
  type CombinedReviewCosign, type ReviewInput, type ReviewResultV1, type ReviewSeatStartupResult,
} from '../../../effects/board/acceptance-gate/review';
import { collectBoard } from '../../../effects/board/collect';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { readRepositoryId } from '../../../effects/board/github-reads';
import { mailboxClientRequest } from '../../../effects/board/mailbox-client';
import { readRecordedInstallProfile } from '../../../effects/host-config/install-state';
import { readCosignInitiator } from '../../../effects/review/cosign-initiator';
import { CosignPrepareError, prepareCosignLaunch } from '../../../effects/review/cosign-prepare';
import { readCosignLaunch, sameCosignParent, type CosignLaunchV1 } from '../../../effects/review/cosign-store';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';
import { executeHerdrSeatPlacement } from '../../../effects/terminal/herdr-app';
import { hcGet } from '../../../effects/terminal/herdr-core';
import { RemoteOnlyCommandError } from '../../installer/command-environment';
import { seatLaunch } from '../seats';
import { cosignStartupStatus, startStandaloneCosign, type CosignStartPorts, type CosignStartResultV1 } from './cosign-start';

export interface BoardCosignInput {
  readonly repo_root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: BoardHostPortsV1;
  readonly parent: number;
  readonly parent_repository: string;
  readonly pr: number;
  readonly decision_url: string;
  readonly expectedHead: string;
  readonly expectedSubject: string;
  readonly verifyCaller: () => { readonly repository_id: string; readonly initiator: CosignActorV1 };
}

export interface BoardCosignResultV1 extends CosignStartResultV1 {
  readonly mode: 'standalone' | 'combined';
  readonly seat: ReviewSeat;
}

type BoardCosignRefusal = 'caller_unverified' | 'repository_mismatch' | 'parent_mismatch' | 'worktree_unverified'
  | 'review_lock_held' | 'combined_start_refused' | Extract<CosignSeatPlan, { status: 'refused' }>['reason'];

export class BoardCosignError extends Error {
  constructor(readonly code: BoardCosignRefusal, message: string = code) {
    super(message);
  }
}

export interface BoardCosignPorts {
  readonly gh_runner?: ReviewInput['gh_runner'];
  readonly collectBoard?: typeof collectBoard;
  readonly reviewLaunch?: ReviewInput['launch'];
  readonly reviewPorts?: ReviewInput['ports'];
  readonly standalonePorts?: Partial<CosignStartPorts>;
}

function requireLocal(env: NodeJS.ProcessEnv): void {
  if (readRecordedInstallProfile(env) === 'cloud') throw new RemoteOnlyCommandError('board cosign');
}

/** Seat-side preflight only. The Supervisor verifies its own binding and native turn at start. */
export function verifyBoardCosignInitiator({ env }: Pick<BoardCosignInput, 'env'>): ReturnType<BoardCosignInput['verifyCaller']> {
  requireLocal(env);
  const key = seatMailboxKey();
  if (!key) throw new BoardCosignError('caller_unverified', 'mail_caller_unbound');
  try {
    const caller = mailboxClientRequest(env, key, { op: 'caller_assignment' });
    if (caller.ok && isRecord(caller.result) && typeof caller.result.repository_id === 'string'
      && /^[1-9][0-9]*$/u.test(caller.result.repository_id)) {
      const { repository_id } = caller.result;
      const initiator = readCosignInitiator({ env, repository_id, callerAssignment: () => caller });
      return { repository_id, initiator };
    }
  } catch {
    // Neither a transport failure nor an unverified native turn identifies the caller.
  }
  throw new BoardCosignError('caller_unverified');
}

/** Only an explicit local request reaches this path. A proposal on the board cannot trigger a start. */
export async function runBoardCosign(input: BoardCosignInput, ports: BoardCosignPorts = {}): Promise<BoardCosignResultV1> {
  const { repo_root, env, host, parent, parent_repository, pr, decision_url, expectedHead, expectedSubject, verifyCaller } = input;
  requireLocal(env);
  const { repository_id, initiator: actor } = verifyCaller();
  const initiator = { ...actor };
  const confirmCaller = () => {
    if (!isDeepStrictEqual(verifyCaller(), { repository_id, initiator })) throw new BoardCosignError('caller_unverified');
  };
  if (!Number.isSafeInteger(parent) || parent < 1 || !Number.isSafeInteger(pr) || pr < 1 || !decision_url) {
    throw new BoardCollectError('cosign needs a parent, a pull request and a decision URL');
  }
  const gh = { repo_root, env, gh_runner: ports.gh_runner };
  if (String(readRepositoryId(gh)) !== repository_id) throw new CosignLiveError('repository_unverified');
  const result = await withReviewLock(repository_id, async (lock): Promise<BoardCosignResultV1> => {
    confirmCaller();
    // The qualified read also keeps a board whose items are in more than one repository.
    const board = await (ports.collectBoard ?? collectBoard)({ ...gh, host, parent, parent_repository });
    const pull = board.pull_requests.find(row => row.number === pr);
    const selected_parent = { parent: board.parent.number, parent_repository: board.parent.repository ?? board.repository };
    if (!sameCosignParent(selected_parent, { parent, parent_repository }) || board.parent.state !== 'open' || !pull) {
      throw new CosignLiveError('board_unbound');
    }
    const { head_ref, head_sha } = pull;
    const readTarget = () => {
      const live = readLiveCosignProposal({ ...gh, parent, parent_repository, pr, decision_url });
      if (live.repository_id !== repository_id || live.repository !== board.repository) throw new CosignLiveError('repository_unverified');
      if (pull.state !== 'open' || pull.is_draft || head_ref !== live.head_ref || head_sha !== live.head_sha || expectedHead !== live.head_sha
        || cosignSubjectDigest(live.proposal.subject) !== expectedSubject) throw new CosignLiveError('pull_request_changed');
      const worktree = worktreeAt({ repo_root }, head_ref, head_sha);
      if ('refusal' in worktree) throw new CosignPrepareError('worktree_unverified');
      return { live, worktree: worktree.path };
    };
    const { live, worktree } = readTarget();
    const { proposal } = live;
    if (readCosignLaunch(env, proposal.subject) !== null) throw new CosignPrepareError('already_reserved');
    const assertCurrent = (path: string) => {
      confirmCaller();
      if (path !== worktree || readTarget().worktree !== worktree) throw new CosignPrepareError('worktree_unverified');
      // A live read can outlast the lock or the initiating assignment.
      lock.assertOwned();
      confirmCaller();
    };
    // Restricted startup can send a key. Give its classifier a fresh observation after the live check.
    const codexStartup = (options: CosignStartPorts['codexStartup'] = {}): CosignStartPorts['codexStartup'] => ({
      env, ...options,
      readTerminal(address, settings) {
        const read = options.readTerminal ?? hcGet;
        const terminal = read(address, settings);
        if (!isCodexTrustDialogRecord(terminal.records?.[CODEX_TRUST_DIALOG_RECORD_ID])) return terminal;
        assertCurrent(worktree);
        return read(address, settings);
      },
    });

    confirmCaller();
    const pool = await readReviewSeatPool(env, ports.reviewPorts?.probeSeatPool);
    confirmCaller();
    let selected: { seat: ReviewSeat; request: CosignRequestV1 } | undefined;
    let reservation: CosignLaunchV1 | undefined;
    let terminal: string | null = null;
    let startup: ReviewSeatStartupResult | null = null;
    const combinedCosign: CombinedReviewCosign = {
      pool, assertCurrent,
      plan({ decision, routes, review }) {
        for (const { seat } of decision.seats) {
          const plan = planCosignSeat({ ...pool, initiator, review, candidate: routes[seat] });
          if (plan.status !== 'planned' || plan.review.mode !== 'combined' || plan.seat !== seat) continue;
          const request = createCosignRequest({ request_id: randomUUID(), subject: proposal.subject, initiator, review });
          selected = { seat, request };
          return seat;
        }
        return null;
      },
      prepare({ start, runtime, worktreePath, seatArgv, reviewPacket }) {
        if (selected?.seat !== start.seat) throw new CosignPrepareError('seat_mismatch');
        const prepared = prepareCosignLaunch({
          env, request: selected.request, parent, parent_repository, proposal, seat: start.seat, host: runtime, worktreePath, seatArgv, reviewPacket,
          authorize: () => assertCurrent(worktree),
        });
        reservation = prepared.reservation;
        return { argv: prepared.argv };
      },
      observeStartup(status) { startup = status; },
    };
    let review: ReviewResultV1 | undefined;
    try {
      // This unique live proposal has no reservation. It cannot supply its own scope receipt.
      review = await runReview({
        ...gh, host, parent, parent_repository, pr, locked_board: { board, lock }, dry_run: false, combinedCosign,
        launch: ports.reviewLaunch ?? ((seat, labels, cwd, route) => seatLaunch(seat, labels, env, cwd, route, pool)),
        ports: {
          ...ports.reviewPorts,
          codexStartup: codexStartup(ports.reviewPorts?.codexStartup),
          placePane(placement) {
            const placed = ports.reviewPorts?.placePane === undefined
              ? executeHerdrSeatPlacement(placement, { env }) : ports.reviewPorts.placePane(placement);
            // A High review also places its independent row. Only the exact reserved launch can name the signer.
            const argv = placement.command === 'hc.run' ? placement.argv : placement.args.argv;
            if (reservation && Array.isArray(argv) && argv.at(-1) === reservation.launch) terminal = placedTerminalAddress(placed);
            return placed;
          },
        },
      });
    } catch (error) {
      if (!reservation) throw error;
      // A marker or submission may have succeeded. Preserve the request for inspection even if its sibling failed.
    }
    if (selected && reservation) {
      const { seat, request: { request_id, subject_sha256 } } = selected;
      const observed = cosignStartupStatus(reservation.host, startup);
      const completed = review?.refused.length === 0 && review.started.some(row => row.seat === seat);
      const status = terminal === null || (observed === 'submitted' && !completed) ? 'launch_unknown' : observed;
      return { mode: 'combined', seat, request_id, subject_sha256, terminal, status };
    }
    if (selected || !review || review.refused.length || review.started.length) {
      throw new BoardCosignError('combined_start_refused');
    }

    const plan = planCosignSeat({ ...pool, initiator, review: { mode: 'standalone' } });
    if (plan.status === 'refused') throw new BoardCosignError(plan.reason);
    const { status, request_id, subject_sha256, terminal: address } = await startStandaloneCosign({
      env, worktree, lock, live, initiator, plan, probes: pool.probes, quota: pool.quota, assertCurrent,
      ports: { ...ports.standalonePorts, codexStartup: codexStartup(ports.standalonePorts?.codexStartup) },
    });
    return { mode: 'standalone', seat: plan.seat, status, request_id, subject_sha256, terminal: address };
  }, env);
  if (result === null) throw new BoardCosignError('review_lock_held');
  return result;
}
