import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import { isAutopilotEnabled } from '../../../core/board/autopilot';
import { activeOpenParents, projectBoardParents } from '../../../core/board/board-snapshot/parents';
import {
  formatCapacityReadyNotice, isOrchestratorSettled, resolveLiveOrchestratorSeat,
} from '../../../core/board/seats-dispatch/capacity-notice';
import { busyRepositoryWorkerCount } from '../../../core/board/seats-dispatch/desk';
import { DispatchError, planDispatch } from '../../../core/board/seats-dispatch/dispatch';
import { seatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import { BoardSourceError } from '../../../core/board/source';
import { readAutopilotSeatsAndQuota, type AttentionQuotaPorts } from '../attention-inbox/seat-quota';
import { readBoardOpenIssues } from '../board-snapshot/parents';
import { BoardCollectError, createConcurrencyLimiter, isRetryableRead, type ConcurrencyLimiter, type GhInput } from '../collect-gh';
import { readParent } from '../collect-parent';
import { readIssueComments } from '../github-reads';
import type { BoardNoticeResult, StartedMailboxService } from '../mailbox-service';
import { readAutopilotStateIfGitRepo } from './autopilot-store';
import { scanReadyStandaloneIssues } from './standalone-intake';

export interface ReadyWorkInput {
  readonly repo_root: string;
  readonly repository_id: number;
  readonly terminals: readonly BoardSeatTerminalReadV1[];
}

export interface ReadyWorkV1 {
  /** The first active parent with a unit that `rh board dispatch` can start. */
  readonly parent: { readonly number: number; readonly ready_units: number } | null;
  readonly standalone_issues: readonly number[];
  /** A GitHub read of a parent or a candidate failed and can succeed later, so ready work can exist that this result does not show. */
  readonly unread: boolean;
}

/** The work of one repository that a free worker can start. Its GitHub reads wait synchronously, so the Supervisor runs it in a thread. */
export async function readReadyWork(
  { repo_root, repository_id, terminals }: ReadyWorkInput,
  ports: AttentionQuotaPorts,
  gh_runner?: GhInput['gh_runner'],
): Promise<ReadyWorkV1> {
  const { seats: configuration, quota: authority } = await readAutopilotSeatsAndQuota(ports);
  if (configuration === null || authority.status !== 'observed') {
    throw new BoardCollectError(authority.status === 'observed' ? 'the seat configuration is unavailable' : authority.reason);
  }
  const { seats } = configuration;
  const quota = seatAccountQuotas(authority.report.accounts, seats.routing);
  const gh = { repo_root, gh_runner };
  const read = readBoardOpenIssues(gh);
  const { database_id, name_with_owner: repository } = read.issues.repository;
  if (database_id !== repository_id) throw new BoardCollectError(`the checkout of repository ${repository_id} now reads ${repository}`);
  let unread = false;
  /** One parent or intake scan that fails does not hide the work of the others. */
  const readyOrNone = async <T>(scan: () => Promise<readonly T[]>): Promise<readonly T[]> => {
    try {
      return await scan();
    } catch (error) {
      if (!(error instanceof DispatchError || error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
      unread ||= isRetryableRead(error);
      return [];
    }
  };
  const standalone_issues = await readyOrNone(async () => {
    const intake = await scanReadyStandaloneIssues({ ...gh, repository, open_issues: read.issues.issues, terminals, seats, quota });
    unread ||= intake.unread;
    return intake.issues;
  });
  for (const { number } of activeOpenParents(projectBoardParents(read).parents, terminals)) {
    const units = await readyOrNone(async () => planDispatch({
      parent: (await readParent({ ...gh, repository, parent: number })).parent,
      terminals, seats, quota,
      readIssueThread: (thread, issue) => readIssueComments(gh, thread, issue),
    }).units);
    if (units.length > 0) return { parent: { number, ready_units: units.length }, standalone_issues, unread };
  }
  return { parent: null, standalone_issues, unread };
}

export interface CapacityReadyPorts {
  /** Its seat list must carry the execution slots, so a held slot counts as a busy worker. */
  readonly host: Pick<BoardHostPortsV1, 'seatTerminals'>;
  readonly service: Pick<StartedMailboxService, 'sendBoardNotice'>;
  readonly readReadyWork: (input: ReadyWorkInput) => Promise<ReadyWorkV1>;
}

interface RepositoryCapacity {
  readonly queue: ConcurrencyLimiter;
  queued: boolean;
  /** Null until the first seat read with auto-pilot on. */
  busy: number | null;
  /** A worker slot became free and no notice reported it yet. */
  freed: boolean;
}

/**
 * The capacity notices of one Supervisor. The memory belongs to the repository, so the windows of several parents
 * share one notice for each freed slot. A refused notice or a failed read keeps the freed slot for the next check.
 */
export function createCapacityReadyNotices({ host, service, readReadyWork: readWork }: CapacityReadyPorts) {
  const repositories = new Map<number, RepositoryCapacity>();

  async function notice(repositoryId: number, repoRoot: string, capacity: RepositoryCapacity): Promise<BoardNoticeResult | null> {
    const state = readAutopilotStateIfGitRepo(repoRoot)?.state;
    if (state === undefined || !isAutopilotEnabled(state)) {
      capacity.busy = null;
      capacity.freed = false;
      return null;
    }
    const read = host.seatTerminals(String(repositoryId));
    if (read.status === 'unavailable') return null;
    const { terminals } = read;
    const target = state.target_parallel_workers;
    const busy = busyRepositoryWorkerCount(terminals);
    capacity.freed = busy < target && (capacity.freed || (capacity.busy !== null && busy < capacity.busy));
    capacity.busy = busy;
    if (!capacity.freed) return null;
    const orchestrator = resolveLiveOrchestratorSeat(terminals);
    if (orchestrator === null || !isOrchestratorSettled(orchestrator)) return null;
    const { parent, standalone_issues, unread } = await readWork({ repo_root: repoRoot, repository_id: repositoryId, terminals });
    let sent: BoardNoticeResult | null = null;
    if (parent !== null || standalone_issues.length > 0) {
      sent = service.sendBoardNotice(String(repositoryId), orchestrator.address, formatCapacityReadyNotice({
        repository_id: repositoryId, parent: parent?.number ?? null, busy, target, ready_units: parent?.ready_units, standalone_issues,
      }), { role: 'orchestrator' });
    }
    if (sent === null ? !unread : sent.status !== 'failed') capacity.freed = false;
    return sent;
  }

  return {
    /** Null means that no notice was due. */
    async check(repositoryId: number, repoRoot: string): Promise<BoardNoticeResult | null> {
      let capacity = repositories.get(repositoryId);
      if (capacity === undefined) {
        capacity = { queue: createConcurrencyLimiter(1), queued: false, busy: null, freed: false };
        repositories.set(repositoryId, capacity);
      }
      const current = capacity;
      // The queued check reads the seats after this call, so it also sees what this call would see.
      if (current.queued) return null;
      current.queued = true;
      return current.queue(() => {
        current.queued = false;
        return notice(repositoryId, repoRoot, current);
      });
    },
  };
}
