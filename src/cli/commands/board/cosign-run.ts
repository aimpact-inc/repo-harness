import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ReviewSeat } from '../../../core/board/acceptance-gate/review';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { placedTerminalAddress } from '../../../core/board/seats-dispatch/pi-seat-startup';
import { seatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import { isRecord } from '../../../core/evidence/is-record';
import { createCosignRequest, type CosignActorV1, type CosignRequestV1 } from '../../../core/review/cosign';
import { CosignLiveError, readLiveCosignProposal } from '../../../effects/board/acceptance-gate/cosign-live';
import { planCosignSeat, type CosignSeatInput, type CosignSeatPlan } from '../../../effects/board/acceptance-gate/cosign-route';
import {
  runReview, withReviewLock, worktreeAt,
  type CombinedReviewCosign, type ReviewInput, type ReviewResultV1,
} from '../../../effects/board/acceptance-gate/review';
import { collectBoard } from '../../../effects/board/collect';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { readRepositoryId } from '../../../effects/board/github-reads';
import { mailboxClientRequest } from '../../../effects/board/mailbox-client';
import { readQuotaReport } from '../../../effects/board/quota';
import { readSeatsConfigurationWithProbes } from '../../../effects/board/seats-dispatch/seats-configuration';
import { readRecordedInstallProfile } from '../../../effects/host-config/install-state';
import { readCosignInitiator } from '../../../effects/review/cosign-initiator';
import { CosignPrepareError, prepareCosignLaunch } from '../../../effects/review/cosign-prepare';
import { readScopeCosign } from '../../../effects/review/cosign-scope';
import { readCosignLaunch, type CosignLaunchV1 } from '../../../effects/review/cosign-store';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';
import { executeHerdrSeatPlacement } from '../../../effects/terminal/herdr-app';
import { RemoteOnlyCommandError } from '../../installer/command-environment';
import { seatLaunch } from '../seats';
import { startStandaloneCosign, type CosignStartPorts, type CosignStartResultV1 } from './cosign-start';

export interface BoardCosignInput {
  readonly repo_root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: BoardHostPortsV1;
  readonly parent: number;
  readonly pr: number;
  readonly decision_url: string;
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

/** The authenticated assignment supplies the repository. The native turn supplies the actor. */
export function verifyBoardCosignInitiator({ env }: Pick<BoardCosignInput, 'env'>): {
  readonly repository_id: string; readonly initiator: CosignActorV1;
} {
  if (readRecordedInstallProfile(env) === 'cloud') throw new RemoteOnlyCommandError('board cosign');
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

type Pool = Pick<CosignSeatInput, 'configuration' | 'probes' | 'quota'>;

async function standalonePool(env: NodeJS.ProcessEnv, ports: BoardCosignPorts): Promise<Pool> {
  const { configuration, probes } = readSeatsConfigurationWithProbes(env, { collectProbes: ports.reviewPorts?.probeSeatPool });
  const { routing } = configuration.seats;
  const report = await readQuotaReport(env, routing.exhausted_at_or_above_used, { seatsConfiguration: configuration });
  return { configuration, probes, quota: seatAccountQuotas(report.accounts, routing) };
}

/** Only an explicit local request reaches this path. A proposal on the board cannot trigger a start. */
export async function runBoardCosign(input: BoardCosignInput, ports: BoardCosignPorts = {}): Promise<BoardCosignResultV1> {
  const { repo_root, env, host, parent, pr, decision_url } = input;
  const caller = verifyBoardCosignInitiator({ env });
  const { repository_id, initiator } = caller;
  if (!Number.isSafeInteger(parent) || parent < 1 || !Number.isSafeInteger(pr) || pr < 1 || !decision_url) {
    throw new BoardCollectError('cosign needs a local parent, pull request and decision URL');
  }
  const gh = { repo_root, env, gh_runner: ports.gh_runner };
  if (String(readRepositoryId(gh)) !== repository_id) throw new CosignLiveError('repository_unverified');
  const result = await withReviewLock(repository_id, async (lock): Promise<BoardCosignResultV1> => {
    const board = (ports.collectBoard ?? collectBoard)({ ...gh, host, parent });
    const live = readLiveCosignProposal({ ...gh, parent, pr, decision_url });
    if (live.repository_id !== repository_id || live.repository !== board.repository) throw new CosignLiveError('repository_unverified');
    const pull = board.pull_requests.find(row => row.number === pr);
    if (board.parent.number !== parent || board.parent.repository !== undefined || board.parent.state !== 'open' || !pull) {
      throw new CosignLiveError('board_unbound');
    }
    if (pull.state !== 'open' || pull.is_draft || pull.head_ref !== live.head_ref || pull.head_sha !== live.head_sha) {
      throw new CosignLiveError('pull_request_changed');
    }
    const worktree = worktreeAt({ repo_root }, live.head_ref, live.head_sha);
    if ('refusal' in worktree) throw new CosignPrepareError('worktree_unverified');
    const { proposal } = live;
    if (readCosignLaunch(env, proposal.subject) !== null) throw new CosignPrepareError('already_reserved');
    const confirmCaller = () => {
      if (!isDeepStrictEqual(verifyBoardCosignInitiator({ env }), caller)) {
        throw new BoardCosignError('caller_unverified');
      }
    };

    let pool: Pool | undefined;
    let selected: { seat: ReviewSeat; request: CosignRequestV1 } | undefined;
    let reservation: CosignLaunchV1 | undefined;
    let terminal: string | null = null;
    const combinedCosign: CombinedReviewCosign = {
      plan({ decision, routes, configuration, probes, quota, review }) {
        pool = { configuration, probes, quota };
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
        if (worktreePath !== worktree.path) throw new CosignPrepareError('worktree_unverified');
        confirmCaller();
        const prepared = prepareCosignLaunch({
          env, request: selected.request, parent, proposal, seat: start.seat, host: runtime, worktreePath, seatArgv, reviewPacket,
        });
        reservation = prepared.reservation;
        return { argv: prepared.argv };
      },
    };
    let review: ReviewResultV1 | undefined;
    try {
      review = await runReview({
        ...gh, host, parent, pr, locked_board: { board, lock }, dry_run: false, readScopeCosign, combinedCosign,
        launch: ports.reviewLaunch ?? ((seat, labels, cwd, route, probes) => seatLaunch(seat, labels, env, cwd, route, { probes })),
        ports: {
          ...ports.reviewPorts,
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
      const submitted = terminal !== null && review?.refused.length === 0 && review.started.some(row => row.seat === seat);
      return { mode: 'combined', seat, request_id, subject_sha256, terminal, status: submitted ? 'submitted' : 'launch_unknown' };
    }
    if (selected || !review || review.refused.length || review.started.length) {
      throw new BoardCosignError('combined_start_refused');
    }

    pool ??= await standalonePool(env, ports);
    const plan = planCosignSeat({ ...pool, initiator, review: { mode: 'standalone' } });
    if (plan.status === 'refused') throw new BoardCosignError(plan.reason);
    confirmCaller();
    const { status, request_id, subject_sha256, terminal: address } = await startStandaloneCosign({
      env, worktree: worktree.path, lock, live, initiator, plan, probes: pool.probes, quota: pool.quota, ports: ports.standalonePorts,
    });
    return { mode: 'standalone', seat: plan.seat, status, request_id, subject_sha256, terminal: address };
  }, env);
  if (result === null) throw new BoardCosignError('review_lock_held');
  return result;
}
