import { ADVISOR_SEAT } from '../../../core/board/seats-dispatch/advisor-seat';
import { STALLED_WORKING_MS } from '../../../core/board/attention-constants';
import { isA22ObservedSeat, type SeatBusyInput } from '../../../core/board/seats-dispatch/desk';
import { seatTerminal } from '../../../core/board/board-snapshot/board';
import { type BoardExecutionV1, type BoardHostPortsV1, type BoardSeatLivenessV1, type BoardSeatTerminalInputV1, type BoardSeatTerminalReadV1, type BoardToolingV1 } from '../../../core/board/board-contract';
import { isResetSeat } from '../../../core/board/seats-dispatch/seat-reset';
import { sha256Hex } from '../../../core/evidence/sha256';
import { HC_MIN_VERSION } from '../../../core/terminal/herdr-pin';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { readAntigravityTranscriptBytes } from '../antigravity-transcript';
import { readSeatSession, readTranscriptBytes } from '../seats-dispatch/seat-reset-store';

const SEAT_GIT_TIMEOUT_MS = 10_000;

/** Deterministic SHA-256 hex digest of sorted unique direct child PIDs. */
export function childPidsDigest(pids: readonly number[]): string {
  const sorted = [...new Set(pids)].sort((left, right) => left - right);
  return sha256Hex(sorted.join(','));
}

function readStageSeatTranscriptBytes(repositoryId: number, seat: string, env: NodeJS.ProcessEnv = process.env): number | null {
  if (!isResetSeat(seat)) return null;
  const session = readSeatSession({ seat, repository: String(repositoryId) });
  if (session === null) return null;
  try {
    if (session.host === 'antigravity') {
      if (session.sessionId === null || (!env.HOME && !env.USERPROFILE)) return null;
      return readAntigravityTranscriptBytes(session.sessionId, session.transcriptPath, env);
    }
    return readTranscriptBytes(session.transcriptPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return null;
    if (error instanceof Error && error.message.endsWith('is not a regular file')) return null;
    throw error;
  }
}

export function tooling(host: BoardHostPortsV1): BoardToolingV1 {
  const herdrApp = { status: 'not_pinned' } as const;
  const version = host.hcVersion();
  return { hc: version.status === 'unavailable' ? version : { status: 'observed', version: version.version, min_version: HC_MIN_VERSION }, herdr_app: herdrApp };
}

/** One orchestrator and one advisor serve the whole repository (#1780): the board of every parent shows them. */
const REPOSITORY_SEATS: ReadonlySet<string> = new Set(['orchestrator', ADVISOR_SEAT]);

export function seatBranch(cwd: string | null): string | null {
  if (cwd === null) return null;
  // The directory selects the repository, so a git variable of this process must not.
  const read = gitSpawnSync(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8', timeout: SEAT_GIT_TIMEOUT_MS });
  return read.error === undefined && read.status === 0 ? read.stdout.trim() : null;
}

/**
 * The seat terminals of this repository and parent: the orchestrator and the
 * advisor by their seat label with any parent label or none; a terminal with
 * an issue or pr label when that issue is an item of this board or that pull
 * request is a pull request of this board, because the sub-issue list owns
 * "this seat belongs to this parent" and a seat can start with no parent
 * label; and a terminal with neither label by this parent label. No such
 * terminal means the seat labels are not written, which the board does not
 * read as "no stuck seats".
 */
export function execution(
  host: BoardHostPortsV1,
  parent: string,
  repositoryId: number,
  items: ReadonlySet<string>,
  pullRequests: ReadonlySet<string>,
  observedAt: string,
  seatTerminalsWithBranches: (terminals: readonly BoardSeatTerminalReadV1[]) => readonly BoardSeatTerminalInputV1[],
  seatScreenHash: (text: string) => string,
): { readonly execution: BoardExecutionV1; readonly seat_liveness: BoardSeatLivenessV1 } {
  const read = host.seatTerminals(String(repositoryId));
  if (read.status === 'unavailable') return { execution: read, seat_liveness: read };
  const ofBoard = ({ seat, issue, pr, parent: label }: BoardSeatTerminalReadV1['labels']): boolean => {
    if (seat !== undefined && REPOSITORY_SEATS.has(seat)) return true;
    if (issue === undefined && pr === undefined) return label === parent;
    return (issue !== undefined && items.has(issue)) || (pr !== undefined && pullRequests.has(pr));
  };
  const terminals = read.terminals.filter(({ labels }) => ofBoard(labels));
  if (terminals.length === 0) {
    const none = { status: 'unavailable', reason: 'no_seat_terminals' } as const;
    return { execution: none, seat_liveness: none };
  }
  return {
    execution: { status: 'observed', terminals: Object.freeze(seatTerminalsWithBranches(terminals).map(seatTerminal)) },
    seat_liveness: seatLiveness(host, repositoryId, terminals, Date.parse(observedAt), seatScreenHash),
  };
}

/** The screen lines that a liveness probe reads. */
const SEAT_SCREEN_LINES = 40;
/**
 * Probe working seats past the bound and monitored seats (including orchestrator and advisor) with no reported status or
 * with a held execution slot behind a `done` or `idle` status. Read the process table once.
 */
function seatLiveness(
  host: BoardHostPortsV1,
  repositoryId: number,
  terminals: readonly (BoardSeatTerminalReadV1 & SeatBusyInput)[],
  now: number,
  seatScreenHash: (text: string) => string,
): BoardSeatLivenessV1 {
  const candidates = terminals.filter(({ state, status, status_ms, execution_slot, labels }) => {
    if (state !== 'live' || labels.seat === undefined) return false;
    if (status === null || (execution_slot === 'held' && (status === 'done' || status === 'idle'))) return isA22ObservedSeat(labels.seat);
    return status === 'working' && status_ms !== null && now - status_ms > STALLED_WORKING_MS;
  });
  if (candidates.length === 0) return { status: 'observed', probes: [] };
  const table = host.childProcessCounts();
  if (table.status === 'unavailable') return table;
  return {
    status: 'observed',
    probes: Object.freeze(candidates.flatMap((terminal) => {
      if (terminal.agent_pid === null) return [];
      const screen = host.seatRead(terminal.address, SEAT_SCREEN_LINES);
      const usable = screen.status === 'observed' && screen.text.trim() !== '';
      const children = table.counts.get(terminal.agent_pid) ?? 0;
      const pids = table.child_pids?.get(terminal.agent_pid);
      const digest = pids !== undefined
        ? childPidsDigest(pids)
        : (table.child_pids !== undefined || children === 0) ? childPidsDigest([]) : null;
      const transcriptBytes = terminal.labels.seat === undefined
        ? null
        : readStageSeatTranscriptBytes(repositoryId, terminal.labels.seat);
      return [Object.freeze({
        address: terminal.address,
        // `status_ms` of a lease holder is the end of its last turn, so A22 measures from its first probe.
        status_ms: terminal.status === 'working' ? terminal.status_ms : null,
        turn: terminal.turn,
        children,
        screen_hash: usable ? seatScreenHash(screen.text) : null,
        child_pids_digest: digest,
        transcript_bytes: transcriptBytes,
      })];
    })),
  };
}
