import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'child_process';
import { dlopen, ptr } from 'bun:ffi';
import type {
  AdvisorTimerHostPortsV1,
  AdvisorTimerTerminalV1,
  AttentionHostFailureV1,
  AttentionHostPortsV1,
  AttentionWatcherV1,
} from '../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board-contract';
import type { CapacityHerdrObservationInput } from '../../core/board/seats-dispatch/capacity';
import { isReviewSeat } from '../../core/board/seats-settings';
import { parseWindowsFiletime, readSessionProcessIdentity } from './task-session-io';
import {
  HERDR_APP_LABEL,
  RH_ADVISOR_TIMER_SERVICE_LABELS,
  RH_ATTENTION_SERVICE_LABELS,
  RH_LABEL,
  type HcLabels,
} from './herdr-labels';
import {
  HERDR_CORE_MAX_OUTPUT_BYTES,
  HERDR_CORE_TIMEOUT_MS,
  HerdrCoreError,
  hcGet,
  hcKill,
  hcList,
  hcListTerminals,
  hcRead,
  hcReadCapacityObservation,
  hcReadLiveChildParents,
  hcRm,
  hcRun,
  hcSend,
  hcSendOwned,
  hcTimeoutMs,
  hcVersion,
  hcWait,
  type HcTerminal,
  type HerdrCoreOptions,
} from './herdr-core';
import { herdrAppList } from './herdr-app';

/** Default timeout for `hc send` in `rh board advisor-timer --watch` (exceeds hc's 60 s wait while input is typed). */
export const ADVISOR_TIMER_SEND_TIMEOUT_MS = 60_000 + HERDR_CORE_TIMEOUT_MS;

const SHELL_NAMES: ReadonlySet<string> = new Set([
  'zsh', 'bash', 'sh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'powershell', 'cmd', 'cmd.exe',
]);

/** True when hc reports that the foreground process is the terminal's own interactive shell (no foreground job running, #4043). */
function isShellAtPrompt(terminal: HcTerminal): boolean {
  if (terminal.pid === null || terminal.foreground === null) return false;
  if (terminal.foreground.pid !== terminal.pid) return false;
  const base = terminal.foreground.name.replace(/^-+/u, '').split(/[\\/]/u).at(-1)?.toLowerCase() ?? '';
  return SHELL_NAMES.has(base);
}

/**
 * The board seat of a terminal. A standalone cosign runs on a review seat but reviews nothing, so the board reads it as
 * `cosign`: no review rule, receipt collection or reap selects it. The row and its PR stay, so a merged-PR closeout still
 * sees the pane, honors its lease and keeps the worktree while it works.
 */
function boardSeat(labels: HcLabels): string | undefined {
  const seat = labels[RH_LABEL.seat];
  return seat !== undefined && isReviewSeat(seat) && labels[RH_LABEL.cosign] !== undefined && labels[RH_LABEL.parent] === undefined
    ? 'cosign' : seat;
}

/** The single seat-terminal mapping for board reads, closeout selection and the observer. */
export function boardSeatTerminals(terminals: readonly (HcTerminal & { readonly agent: string | null })[]): BoardSeatTerminalReadV1[] {
  return terminals.filter(terminal => terminal.labels[RH_LABEL.service] === undefined).map(terminal => ({
    address: terminal.address, name: terminal.name, agent: terminal.agent, state: terminal.state, status: terminal.status?.state ?? null,
    status_kind: terminal.status?.kind ?? null, status_msg: terminal.status?.msg ?? null, status_ms: terminal.status_ms ?? null,
    turn: terminal.turn, cwd: terminal.cwd ?? null, foreground_cwd: terminal.foreground?.cwd ?? null, foreground_is_shell: isShellAtPrompt(terminal),
    where: terminal.labels[HERDR_APP_LABEL.where] ?? null,
    agent_pid: terminal.foreground?.pid ?? terminal.pid,
    labels: { seat: boardSeat(terminal.labels), issue: terminal.labels[RH_LABEL.issue], pr: terminal.labels[RH_LABEL.pr], parent: terminal.labels[RH_LABEL.parent] },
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

/**
 * Read-only Herdr observation for the private-repository capacity snapshot (#3976).
 * Reads only machine connection state and live repo-harness worker seat labels/status words;
 * never reads terminal text (`hc read`), `status.msg`, `cwd`, `argv`, or `space.folder`.
 * Returns `null` when `hc` is unavailable.
 */
export function readCapacityHerdrObservation(
  options: HerdrCoreOptions = {},
  allowedMachineAliases: readonly string[] = [],
): CapacityHerdrObservationInput | null {
  const allowedMachines = new Set(allowedMachineAliases);
  return hcReadCapacityObservation(options, allowedMachineAliases, () => {
    const spaceNamesById = new Map<string, string>();
    try {
      for (const space of herdrAppList(options).spaces) {
        if (space.machine === null) {
          spaceNamesById.set(`/${space.id}`, space.name);
        } else if (allowedMachines.has(space.machine) && space.id.startsWith(`${space.machine}/`)) {
          spaceNamesById.set(space.id, space.name);
        }
      }
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
    }
    return spaceNamesById;
  });
}

interface ProcessParent { readonly pid: number; readonly ppid: number }
type WindowsProcessKernel32 = {
  readonly symbols: {
    CreateToolhelp32Snapshot(flags: number, pid: number): bigint;
    Process32FirstW(snapshot: bigint, entry: ReturnType<typeof ptr>): number;
    Process32NextW(snapshot: bigint, entry: ReturnType<typeof ptr>): number;
    CloseHandle(handle: bigint): number;
  };
  close(): void;
};
interface BoardProcessPorts {
  readonly platform?: NodeJS.Platform;
  readonly windowsProcessParents?: () => readonly ProcessParent[] | null;
  readonly windowsStartTime?: (pid: number) => string | null;
  readonly openWindowsKernel32?: () => WindowsProcessKernel32;
  readonly spawnProcess?: (file: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;
}

function openWindowsProcessKernel32(): WindowsProcessKernel32 {
  return dlopen('kernel32.dll', {
    CreateToolhelp32Snapshot: { args: ['u32', 'u32'], returns: 'u64' },
    Process32FirstW: { args: ['u64', 'ptr'], returns: 'i32' },
    Process32NextW: { args: ['u64', 'ptr'], returns: 'i32' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
  }) as unknown as WindowsProcessKernel32;
}

function windowsProcessParents(openKernel32: () => WindowsProcessKernel32 = openWindowsProcessKernel32): ProcessParent[] | null {
  let kernel32: WindowsProcessKernel32;
  try { kernel32 = openKernel32(); } catch { return null; }
  const api = kernel32.symbols;
  try {
    const snapshot = api.CreateToolhelp32Snapshot(0x00000002, 0); // TH32CS_SNAPPROCESS
    if (snapshot === 0xffffffffffffffffn) return null; // INVALID_HANDLE_VALUE
    try {
      // 64-bit PROCESSENTRY32W: dwSize at byte 0, process ID at 8, parent ID at 32.
      const entry = new Uint32Array(568 / 4);
      entry[0] = entry.byteLength;
      const address = ptr(entry);
      if (api.Process32FirstW(snapshot, address) === 0) return null;
      const rows: ProcessParent[] = [];
      do {
        const pid = entry[2]!;
        if (pid !== 0) rows.push({ pid, ppid: entry[8]! });
      } while (api.Process32NextW(snapshot, address) !== 0);
      return rows;
    } finally { api.CloseHandle(snapshot); }
  } finally { kernel32.close(); }
}

/**
 * Windows never clears th32ParentProcessID when a parent exits. Keep an edge
 * only when the parent is live in the snapshot and started no later than the child.
 */
function filterLiveWindowsParents(
  rows: readonly ProcessParent[],
  windowsStartTime?: (pid: number) => string | null,
): ProcessParent[] {
  const livePids = new Set(rows.map(row => row.pid));
  const startTimes = new Map<number, bigint | null | 'unreadable'>();
  const readStartTime = (pid: number): bigint | null | 'unreadable' => {
    const cached = startTimes.get(pid);
    if (cached !== undefined) return cached;
    let result: bigint | null | 'unreadable';
    try {
      const identity = readSessionProcessIdentity(pid, { platform: 'win32', windowsStartTime });
      result = identity === null ? null : (parseWindowsFiletime(identity) ?? 'unreadable');
    } catch {
      result = 'unreadable';
    }
    startTimes.set(pid, result);
    return result;
  };
  const filtered: ProcessParent[] = [];
  for (const row of rows) {
    if (row.ppid < 1 || row.ppid === row.pid || !livePids.has(row.ppid)) continue;
    const parentStart = readStartTime(row.ppid);
    if (typeof parentStart !== 'bigint') continue;
    const childStart = readStartTime(row.pid);
    if (typeof childStart !== 'bigint' || childStart < parentStart) continue;
    filtered.push(row);
  }
  return filtered;
}

function posixProcessParents(options: HerdrCoreOptions, spawnProcess: NonNullable<BoardProcessPorts['spawnProcess']>): ProcessParent[] | null {
  const ps = spawnProcess('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', env: { ...(options.env ?? process.env), LC_ALL: 'C' }, timeout: hcTimeoutMs(options), maxBuffer: HERDR_CORE_MAX_OUTPUT_BYTES });
  if (ps.error !== undefined || ps.status !== 0) return null;
  const rows: ProcessParent[] = [];
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
    if (match !== null) rows.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  return rows;
}

/** The board host port (#1505): the seat terminals of one repository with their parent labels (#1780), the hc version, the live-child check (#3738), and the advisor seat send and read (#1756). */
export function boardHostPorts(options: HerdrCoreOptions = {}, processes: BoardProcessPorts = {}): BoardReapHostPortsV1 {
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
    advisorSend: (address, text) => {
      try {
        return { status: 'sent', ...hcSend(address, text, options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    seatRead: (address, lines) => {
      try {
        return { status: 'observed', ...hcRead(address, lines, options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    childProcessCounts: () => {
      const windows = (processes.platform ?? process.platform) === 'win32';
      const rows = windows
        ? (processes.windowsProcessParents ?? (() => windowsProcessParents(processes.openWindowsKernel32)))()
        : posixProcessParents(options, processes.spawnProcess ?? spawnSync);
      if (rows === null) return { status: 'unavailable', reason: windows ? 'windows_process_table_unavailable' : 'ps_unavailable' };
      const active = windows ? filterLiveWindowsParents(rows, processes.windowsStartTime) : rows;
      const counts = new Map<number, number>();
      const childPids = new Map<number, number[]>();
      for (const { pid, ppid } of active) {
        counts.set(ppid, (counts.get(ppid) ?? 0) + 1);
        const list = childPids.get(ppid);
        if (list === undefined) childPids.set(ppid, [pid]);
        else list.push(pid);
      }
      return { status: 'observed', counts, child_pids: childPids };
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

const noticeSenderUnbound: AttentionHostPortsV1['send'] = () => ({
  status: 'failed', reason: 'mailbox_service_required', detail: 'Board notices go through the mailbox service of the Supervisor',
});

/**
 * The attention watcher host port (#1509): watcher terminals by the service label, and state and wait on seat terminals.
 * The Supervisor replaces `send` with its notice routes. Without them a notice fails; no notice text enters a pane.
 */
export function attentionHostPorts(options: HerdrCoreOptions = {}, send: AttentionHostPortsV1['send'] = noticeSenderUnbound): AttentionHostPortsV1 {
  const failed = (error: unknown): AttentionHostFailureV1 => {
    if (error instanceof HerdrCoreError) return { status: 'failed', reason: `hc_${error.reason}`, detail: error.message };
    throw error;
  };
  const scoped = (scope: { readonly repository: number; readonly parent: number }): HcLabels =>
    ({ ...RH_ATTENTION_SERVICE_LABELS, [RH_LABEL.repository]: String(scope.repository), [RH_LABEL.parent]: String(scope.parent) });
  const watcher = (terminal: HcTerminal): AttentionWatcherV1 => ({
    address: terminal.address, state: terminal.state,
    repository: terminal.labels[RH_LABEL.repository] ?? null, parent: terminal.labels[RH_LABEL.parent] ?? null,
  });
  return {
    ownTerminal: () => {
      const address = (options.env ?? process.env).HC_TERMINAL_ID;
      if (address === undefined || address === '') return { status: 'failed', reason: 'not_watcher', detail: 'HC_TERMINAL_ID is not set' };
      try {
        const terminal = hcGet(address, options);
        if (terminal.labels[RH_LABEL.service] !== RH_ATTENTION_SERVICE_LABELS[RH_LABEL.service]) {
          return { status: 'failed', reason: 'not_watcher', detail: `terminal ${terminal.address} has no attention service label` };
        }
        return { status: 'observed', ...watcher(terminal) };
      } catch (error) { return failed(error); }
    },
    watchers: (scope) => {
      try {
        const terminals = hcListTerminals(scope === undefined ? RH_ATTENTION_SERVICE_LABELS : scoped(scope), { ...options, all: true });
        return { status: 'observed', watchers: terminals.map(watcher) };
      } catch (error) { return failed(error); }
    },
    startWatcher: (scope, cwd, argv) => {
      // The live orchestrator seat of the repository is the hc parent: hc types a note about the watcher into it when the watcher exits.
      // Without exactly one live orchestrator terminal the watcher has no parent.
      const seats = readRepositorySeats(String(scope.repository), false, options);
      if (seats.status === 'unavailable') return { status: 'failed', reason: seats.reason, detail: 'hc did not list the seat terminals' };
      const orchestrators = seats.terminals.filter(terminal => terminal.labels.seat === 'orchestrator' && terminal.state === 'live');
      const parent = orchestrators.length === 1 ? orchestrators[0]!.address : undefined;
      try {
        const run = parent === undefined ? { noParent: true } : { parent, outliveParent: true };
        return { status: 'started', address: hcRun({ argv: [...argv], labels: scoped(scope), cwd, ...run, keep: true }, options).address };
      } catch (error) { return failed(error); }
    },
    send,
    state: (terminal) => {
      try {
        const current = hcGet(terminal, options);
        return { status: 'observed', ended: current.state !== 'live', state: current.status?.state ?? null };
      } catch (error) { return failed(error); }
    },
    wait: (terminal, seconds) => {
      try {
        const result = hcWait(terminal, seconds, options);
        // hc reports `ended: true` for a live terminal that stopped working (reason `status`) as well as for an exit;
        // the program ended only when the terminal is no longer live.
        const ended = result.ended && hcGet(terminal, options).state !== 'live';
        return { status: 'observed', ended, reason: result.reason, state: result.status?.state ?? null };
      } catch (error) { return failed(error); }
    },
    seatTerminals: (repositoryId) => readRepositorySeats(repositoryId, false, options),
  };
}

export interface AdvisorTimerHostPortsOptions extends HerdrCoreOptions {
  /** Short timeout applied only to `advisor-timer start` (`timers(repository)` and `startTimer`). */
  readonly startTimeoutMs?: number;
  /** Timeout for `hc send` in `advisor-timer --watch` (defaults to `ADVISOR_TIMER_SEND_TIMEOUT_MS`, > 60 s). */
  readonly sendTimeoutMs?: number;
}

/** The repository advisor timer host port (#3762): advisor-timer terminals by service label, live orchestrators, and hc send. */
export function advisorTimerHostPorts(options: AdvisorTimerHostPortsOptions = {}): AdvisorTimerHostPortsV1 {
  const startOptions: HerdrCoreOptions = options.startTimeoutMs === undefined
    ? options
    : { ...options, timeoutMs: options.startTimeoutMs };
  const sendTimeoutMs = options.sendTimeoutMs ?? ADVISOR_TIMER_SEND_TIMEOUT_MS;
  const failed = (error: unknown): AttentionHostFailureV1 => {
    if (error instanceof HerdrCoreError) return { status: 'failed', reason: `hc_${error.reason}`, detail: error.message };
    throw error;
  };
  const scoped = (repository: number): HcLabels =>
    ({ ...RH_ADVISOR_TIMER_SERVICE_LABELS, [RH_LABEL.repository]: String(repository) });
  const timer = (terminal: HcTerminal): AdvisorTimerTerminalV1 => ({
    address: terminal.address,
    state: terminal.state,
    repository: terminal.labels[RH_LABEL.repository] ?? null,
  });
  return {
    ownTerminal: () => {
      const address = (options.env ?? process.env).HC_TERMINAL_ID;
      if (address === undefined || address === '') return { status: 'failed', reason: 'not_advisor_timer', detail: 'HC_TERMINAL_ID is not set' };
      try {
        const terminal = hcGet(address, options);
        if (terminal.labels[RH_LABEL.service] !== RH_ADVISOR_TIMER_SERVICE_LABELS[RH_LABEL.service]) {
          return { status: 'failed', reason: 'not_advisor_timer', detail: `terminal ${terminal.address} has no advisor-timer service label` };
        }
        return { status: 'observed', ...timer(terminal) };
      } catch (error) { return failed(error); }
    },
    timers: (repository) => {
      const timerOptions = repository === undefined ? options : startOptions;
      try {
        const terminals = hcListTerminals(repository === undefined ? RH_ADVISOR_TIMER_SERVICE_LABELS : scoped(repository), { ...timerOptions, all: true });
        return { status: 'observed', timers: terminals.map(timer) };
      } catch (error) { return failed(error); }
    },
    liveOrchestratorRepositories: () => {
      try {
        const terminals = hcListTerminals({ [RH_LABEL.seat]: 'orchestrator' }, options);
        const repositories = [...new Set(
          terminals
            .filter(entry => entry.state === 'live' && entry.labels[RH_LABEL.service] === undefined)
            .map(entry => entry.labels[RH_LABEL.repository])
            .filter((value): value is string => value !== undefined),
        )];
        return { status: 'observed', repositories };
      } catch (error) { return failed(error); }
    },
    startTimer: (repository, cwd, argv) => {
      // One live orchestrator is the hc parent (with --outlive-parent so the timer survives resets and notifies on exit).
      const seats = readRepositorySeats(String(repository), false, startOptions);
      if (seats.status === 'unavailable') return { status: 'failed', reason: seats.reason, detail: 'hc did not list the seat terminals' };
      const orchestrators = seats.terminals.filter(terminal => terminal.labels.seat === 'orchestrator' && terminal.state === 'live');
      const parent = orchestrators.length === 1 ? orchestrators[0]!.address : undefined;
      try {
        const run = parent === undefined ? { noParent: true } : { parent, outliveParent: true };
        return { status: 'started', address: hcRun({ argv: [...argv], labels: scoped(repository), cwd, ...run, keep: true }, startOptions).address };
      } catch (error) { return failed(error); }
    },
    send: (terminal, text) => {
      const outcome = hcSendOwned(terminal, text, options, { ...options, timeoutMs: sendTimeoutMs });
      if (outcome.phase === 'sent') return { status: 'sent' };
      if (outcome.phase === 'send_failed' && outcome.error.reason === 'timeout') {
        return { status: 'unknown', reason: 'hc_send_timeout', detail: outcome.error.message };
      }
      return failed(outcome.error);
    },
  };
}
