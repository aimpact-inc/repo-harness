import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { placedTerminalAddress } from '../../../core/board/seats-dispatch/pi-seat-startup';
import type { SeatPoolProbe } from '../../../core/board/seats-dispatch/seat-pool';
import type { SeatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import { createCosignRequest, type CosignActorV1 } from '../../../core/review/cosign';
import { isReviewRuntimeId, type ReviewRuntimeId } from '../../../core/review/review-runtimes';
import type { LiveCosignProposalV1 } from '../../../effects/board/acceptance-gate/cosign-live';
import { planCosignSeat, type CosignSeatPlan } from '../../../effects/board/acceptance-gate/cosign-route';
import type { ReviewLockHold, ReviewSeatStartupResult } from '../../../effects/board/acceptance-gate/review';
import { claudeRepositoryRefusal } from '../../../effects/board/claude-repository-trust';
import { confirmCodexRestrictedFolderStartup, type CodexSeatStartupOptions } from '../../../effects/board/seats-dispatch/codex-seat-startup';
import { waitForPiSeatStartup, type PiSeatStartupOptions } from '../../../effects/board/seats-dispatch/pi-seat-startup';
import { readSeatsConfiguration } from '../../../effects/board/seats-dispatch/seats-configuration';
import { CosignPrepareError, prepareCosignLaunch } from '../../../effects/review/cosign-prepare';
import { readCosignLaunch } from '../../../effects/review/cosign-store';
import { HERDR_APP_NOT_SENT, buildHerdrSeatPlacement, executeHerdrSeatPlacement, resolveRepositorySpace } from '../../../effects/terminal/herdr-app';
import { HerdrCoreError } from '../../../effects/terminal/herdr-core';
import { SeatProviderUnavailableError } from '../seats';
import { effectiveSeatLaunch } from '../seats-launch';

export type CosignStartErrorCode =
  | 'plan_not_standalone' | 'lock_mismatch' | 'seat_plan_stale' | 'seat_mismatch' | 'claude_not_trusted';

export class CosignStartError extends Error {
  constructor(readonly code: CosignStartErrorCode) {
    super(`cosign start refused: ${code}`);
    this.name = 'CosignStartError';
  }
}

/** Process boundaries of one start, as in `ReviewPorts`. Tests replace them. */
export interface CosignStartPorts {
  readonly launch: typeof effectiveSeatLaunch;
  readonly resolveSpace: typeof resolveRepositorySpace;
  readonly placePane: typeof executeHerdrSeatPlacement;
  readonly piStartup: PiSeatStartupOptions;
  readonly codexStartup: CodexSeatStartupOptions;
}

export interface StartStandaloneCosignInput {
  /** The environment of `withReviewLock`, of the live read and of the plan. */
  readonly env: NodeJS.ProcessEnv;
  /** The root of the worktree that the caller verified at the pull request head. */
  readonly worktree: string;
  readonly lock: ReviewLockHold;
  readonly assertCurrent: (worktreePath: string) => void;
  /** Read inside the lock. */
  readonly live: LiveCosignProposalV1;
  readonly initiator: CosignActorV1;
  readonly plan: CosignSeatPlan;
  /** The exact probes and quota of `plan`. */
  readonly probes: readonly SeatPoolProbe[];
  readonly quota: SeatAccountQuotas;
  readonly ports?: Partial<CosignStartPorts>;
}

/**
 * - `submitted`: Herdr named the terminal and the Pi or Codex startup check passed. It is no verdict.
 * - `exited`: the seat stopped at startup.
 * - `not_submitted`: Herdr sent no request.
 * - `launch_unknown`: the seat may exist.
 */
export type CosignStartStatus = 'submitted' | 'exited' | 'not_submitted' | 'launch_unknown';

export interface CosignStartResultV1 {
  readonly request_id: string;
  readonly subject_sha256: string;
  readonly status: CosignStartStatus;
  readonly terminal: string | null;
}

function refuse(code: CosignStartErrorCode): never {
  throw new CosignStartError(code);
}

function canonicalWorktree(path: string): string {
  try { return realpathSync.native(path); } catch { throw new CosignPrepareError('worktree_unverified'); }
}

/** The one startup mapping of both cosign modes. Claude has no startup check. Null: no check of another host finished. */
export function cosignStartupStatus(host: ReviewRuntimeId, observed: ReviewSeatStartupResult | null): CosignStartStatus {
  if (host === 'claude' || observed === 'started' || observed === 'ready' || observed === 'confirmed') return 'submitted';
  return observed === 'exited' ? 'exited' : 'launch_unknown';
}

async function startupStatus(
  host: ReviewRuntimeId,
  input: Parameters<typeof confirmCodexRestrictedFolderStartup>[0],
  env: NodeJS.ProcessEnv,
  ports: Partial<CosignStartPorts>,
): Promise<CosignStartStatus> {
  if (host === 'claude') return cosignStartupStatus(host, null);
  const { status } = host === 'pi'
    ? await waitForPiSeatStartup(input, { env, ...ports.piStartup })
    : await confirmCodexRestrictedFolderStartup(input, { env, ...ports.codexStartup });
  return cosignStartupStatus(host, status);
}

/**
 * Start one standalone cosign seat. A throw means that no seat was submitted. A returned result means that the subject
 * is reserved for good: every status other than `submitted` needs a person, and no status permits a second start.
 */
export async function startStandaloneCosign(input: StartStandaloneCosignInput): Promise<CosignStartResultV1> {
  const { env, lock, live, initiator, plan, probes, quota, ports = {} } = input;
  const { subject } = live.proposal;
  if (plan.status !== 'planned' || plan.review.mode !== 'standalone') refuse('plan_not_standalone');
  if (lock.repository_id !== subject.repository_id) refuse('lock_mismatch');
  lock.assertOwned();
  const review = { mode: 'standalone' } as const;
  // A planned gatekeeper route launches as given, so a changed seat configuration must be refused here.
  const configuration = readSeatsConfiguration(env, { probes });
  if (!isDeepStrictEqual(planCosignSeat({ configuration, probes, quota, initiator, review }), plan)) refuse('seat_plan_stale');
  // `prepareCosignLaunch` decides this again. The early read avoids starting services for a reserved subject.
  if (readCosignLaunch(env, subject) !== null) throw new CosignPrepareError('already_reserved');

  const worktree = canonicalWorktree(input.worktree);
  const request = createCosignRequest({ request_id: randomUUID(), subject, initiator, review });
  const labels = { repositoryId: subject.repository_id, pr: String(subject.pr), cosignRequestId: request.request_id };
  input.assertCurrent(worktree);
  const { launch, effective, effectiveId } = await (ports.launch ?? effectiveSeatLaunch)(plan.seat, labels, env, worktree, {
    planned: plan.route, preflight: { probes, quota }, checkAvailability: true,
    providerUnavailable: message => new SeatProviderUnavailableError(message),
  });
  const host = launch.runtime;
  if (launch.seat !== plan.seat || effectiveId !== plan.route.id || host !== effective.runtime || !isReviewRuntimeId(host)
    || !isDeepStrictEqual(effective, plan.route.seat)) refuse('seat_mismatch');
  // A cosign grants no trust. A repository that Claude Code does not trust yet keeps its ordinary prompt.
  if (host === 'claude' && claudeRepositoryRefusal(worktree, env, 'read_only') !== null) refuse('claude_not_trusted');
  // Nothing releases a reservation, so a missing space must fail before it.
  const space = (ports.resolveSpace ?? resolveRepositorySpace)(worktree, { env, repositoryId: subject.repository_id });
  input.assertCurrent(worktree);
  lock.assertOwned();
  const { argv, input: { worktree: folder } } = prepareCosignLaunch({
    env, worktreePath: worktree, proposal: live.proposal, seatArgv: launch.argv, request, seat: plan.seat, host,
    parent: live.parent, parent_repository: live.parent_repository,
    authorize: () => input.assertCurrent(worktree),
  });

  const result = (status: CosignStartStatus, terminal: string | null): CosignStartResultV1 =>
    Object.freeze({ request_id: request.request_id, subject_sha256: request.subject_sha256, status, terminal });
  try {
    input.assertCurrent(folder);
    lock.assertOwned();
  } catch {
    return result('not_submitted', null);
  }
  let placement: Record<string, unknown>;
  try {
    placement = (ports.placePane ?? executeHerdrSeatPlacement)(
      buildHerdrSeatPlacement({ space: space.id, folder, argv, baseTabName: launch.tab, tabs: space.tabs }), { env });
  } catch (error) {
    return result(error instanceof HerdrCoreError && HERDR_APP_NOT_SENT.has(error.reason) ? 'not_submitted' : 'launch_unknown', null);
  }
  const terminal = placedTerminalAddress(placement);
  if (terminal === null) return result('launch_unknown', null);
  try {
    const expected = { repository: labels.repositoryId, seat: plan.seat, pr: labels.pr };
    return result(await startupStatus(host, { placement, argv, expected }, env, ports), terminal);
  } catch {
    return result('launch_unknown', terminal);
  }
}
