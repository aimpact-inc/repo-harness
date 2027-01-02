import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board-contract';
import {
  HERDR_APP_LABEL,
  RH_LABEL,
} from './herdr-labels';
import {
  HerdrCoreError,
  hcGet,
  hcKill,
  hcList,
  hcListTerminals,
  hcReadLiveChildParents,
  hcRm,
  hcVersion,
  type HcTerminal,
  type HerdrCoreOptions,
} from './herdr-core';

const SHELL_NAMES: ReadonlySet<string> = new Set([
  'zsh', 'bash', 'sh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'powershell', 'cmd', 'cmd.exe',
]);

const isShell = (name: string): boolean => SHELL_NAMES.has(name.replace(/^-+/u, '').split(/[\\/]/u).at(-1)?.toLowerCase() ?? '');

/** True when hc reports that the foreground process is the terminal's own interactive shell (no foreground job running, #4043). */
function isShellAtPrompt(terminal: HcTerminal): boolean {
  if (terminal.pid === null || terminal.foreground === null) return false;
  return terminal.foreground.pid === terminal.pid && isShell(terminal.foreground.name);
}

/**
 * True when the agent of a seat has ended and the shell that `seatLoginShell` leaves is in the foreground. A seat in a new
 * tab has two login shells, so that shell need not be the terminal's own process. A shell with a command (`-c`) still launches the agent.
 */
export function isLeftoverShell({ foreground }: Pick<HcTerminal, 'foreground'>): boolean {
  return foreground !== null && isShell(foreground.name) && !foreground.argv.slice(1).some(flag => /^-[a-z]*c[a-z]*$/u.test(flag));
}

/** The single seat-terminal mapping for board reads, closeout selection and the observer. */
export function boardSeatTerminals(terminals: readonly (HcTerminal & { readonly agent: string | null })[]): BoardSeatTerminalReadV1[] {
  return terminals.filter(terminal => terminal.labels[RH_LABEL.service] === undefined).map(terminal => ({
    address: terminal.address, name: terminal.name, agent: terminal.agent, state: terminal.state, status: terminal.status?.state ?? null,
    status_kind: terminal.status?.kind ?? null, status_msg: terminal.status?.msg ?? null, status_ms: terminal.status_ms ?? null,
    turn: terminal.turn, cwd: terminal.cwd ?? null, foreground_cwd: terminal.foreground?.cwd ?? null, foreground_is_shell: isShellAtPrompt(terminal),
    where: terminal.labels[HERDR_APP_LABEL.where] ?? null,
    labels: { seat: terminal.labels[RH_LABEL.seat], issue: terminal.labels[RH_LABEL.issue], pr: terminal.labels[RH_LABEL.pr], parent: terminal.labels[RH_LABEL.parent] },
  }));
}

/** The seat terminals of one repository (#1780); the board read, the closeout listing and the watcher start share it. */
function readRepositorySeats(repositoryId: string, all: boolean, options: HerdrCoreOptions): ReturnType<BoardHostPortsV1['seatTerminals']> {
  try {
    // A watcher terminal (#1509) carries the repository and parent labels too, but it is a program, not a seat.
    const labels = { [RH_LABEL.repository]: repositoryId };
    const listed = hcList(labels, { ...options, all });
    if (listed.length === 0) return { status: 'observed', terminals: [] };
    const agents = new Map(listed.map(row => [row.address, row.agent] as const));
    const terminals = boardSeatTerminals(
      hcListTerminals(labels, { ...options, all })
        .map(terminal => ({ ...terminal, agent: agents.get(terminal.address) ?? null })),
    );
    return { status: 'observed', terminals };
  } catch (error) {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` };
    throw error;
  }
}

/** The board host port (#1505): the seat terminals of one repository with their parent labels (#1780), the hc version, and the live-child check (#3738). */
export function boardHostPorts(options: HerdrCoreOptions = {}): BoardReapHostPortsV1 {
  const unavailable = (error: unknown) => {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` } as const;
    throw error;
  };
  const readSeatTerminals = (repositoryId: string, all: boolean) => readRepositorySeats(repositoryId, all, options);
  return {
    seatTerminals: (repositoryId) => readSeatTerminals(repositoryId, false),
    closeoutTerminals: (repositoryId) => readSeatTerminals(repositoryId, true),
    liveChildParents: (candidates) => hcReadLiveChildParents(candidates, options),
    hcVersion: () => {
      try {
        return { status: 'observed', version: hcVersion(options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    closeTerminal: (address) => {
      try {
        // hc rm refuses a live terminal, so a kill that did not finish the program keeps the terminal.
        if (hcGet(address, options).state === 'live' && hcKill(address, options).state !== 'finished') return { status: 'unavailable', reason: 'hc_kill_unfinished' };
        hcRm(address, options);
        return { status: 'closed' };
      } catch (error) {
        return unavailable(error);
      }
    },
  };
}
