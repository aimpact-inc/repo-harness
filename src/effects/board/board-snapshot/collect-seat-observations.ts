import { seatTerminal } from '../../../core/board/board-snapshot/board';
import { type BoardExecutionV1, type BoardHostPortsV1, type BoardSeatTerminalInputV1, type BoardSeatTerminalReadV1, type BoardToolingV1 } from '../../../core/board/board-contract';
import { HC_MIN_VERSION } from '../../../core/terminal/herdr-pin';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';

const SEAT_GIT_TIMEOUT_MS = 10_000;

export function tooling(host: BoardHostPortsV1): BoardToolingV1 {
  const herdrApp = { status: 'not_pinned' } as const;
  const version = host.hcVersion();
  return { hc: version.status === 'unavailable' ? version : { status: 'observed', version: version.version, min_version: HC_MIN_VERSION }, herdr_app: herdrApp };
}

export function seatBranch(cwd: string | null): string | null {
  if (cwd === null) return null;
  // The directory selects the repository, so a git variable of this process must not.
  const read = gitSpawnSync(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8', timeout: SEAT_GIT_TIMEOUT_MS });
  return read.error === undefined && read.status === 0 ? read.stdout.trim() : null;
}

/**
 * The seat terminals of this repository and parent: the orchestrator by its
 * seat label with any parent label or none, because one serves the whole
 * repository (#1780); a terminal with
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
  seatTerminalsWithBranches: (terminals: readonly BoardSeatTerminalReadV1[]) => readonly BoardSeatTerminalInputV1[],
): { readonly execution: BoardExecutionV1 } {
  const read = host.seatTerminals(String(repositoryId));
  if (read.status === 'unavailable') return { execution: read };
  const ofBoard = ({ seat, issue, pr, parent: label }: BoardSeatTerminalReadV1['labels']): boolean => {
    if (seat === 'orchestrator') return true;
    if (issue === undefined && pr === undefined) return label === parent;
    return (issue !== undefined && items.has(issue)) || (pr !== undefined && pullRequests.has(pr));
  };
  const terminals = read.terminals.filter(({ labels }) => ofBoard(labels));
  if (terminals.length === 0) {
    const none = { status: 'unavailable', reason: 'no_seat_terminals' } as const;
    return { execution: none };
  }
  return {
    execution: { status: 'observed', terminals: Object.freeze(seatTerminalsWithBranches(terminals).map(seatTerminal)) },
  };
}
