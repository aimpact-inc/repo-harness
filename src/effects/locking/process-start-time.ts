import { dlopen, type Library, type Pointer } from 'bun:ffi';
import { readdirSync, readFileSync } from 'fs';
import { processExists } from '../process-group-termination';

let linuxBootId: string | undefined;
let ownStartTime: string | undefined;

function unreadable(pid: number, detail: string): Error {
  return new Error(`cannot read the process start time of pid ${pid}: ${detail}`);
}

function readLinuxBootId(): string {
  if (linuxBootId === undefined) {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    if (!/^[0-9a-f-]{36}$/i.test(value)) throw new Error('cannot read the Linux boot ID');
    linuxBootId = value;
  }
  return linuxBootId;
}

export interface LinuxProcStat {
  readonly state: string;
  readonly pgrp: number;
  readonly startTicks: string;
}

export function isLinuxDeadState(state: string): boolean {
  return state === 'Z' || state === 'X' || state === 'x';
}

export function parseLinuxProcStat(stat: string): LinuxProcStat | null {
  const close = stat.lastIndexOf(')');
  if (close === -1 || stat[close + 1] !== ' ') return null;
  // The command name in field 2 may hold spaces and parentheses; fields after
  // its closing parenthesis start at field 3 (state=0, pgrp=2, starttime=19).
  const fields = stat.slice(close + 2).trimEnd().split(' ');
  const state = fields[0];
  const pgrpText = fields[2];
  const startTicks = fields[19];
  if (state === undefined || state.length !== 1) return null;
  if (pgrpText === undefined || !/^-?\d+$/.test(pgrpText)) return null;
  const pgrp = Number(pgrpText);
  if (!Number.isSafeInteger(pgrp)) return null;
  if (startTicks === undefined || !/^\d+$/.test(startTicks)) return null;
  return { state, pgrp, startTicks };
}

/**
 * On Linux, a process whose main thread called `pthread_exit()` has a zombie
 * thread-group leader (`/proc/<pid>/stat` = `Z`) while sibling threads remain
 * live under `/proc/<pid>/task/<tid>/stat`. Returns `'dead'` only when every
 * observed task is dead (or `/proc/<pid>/task` vanished with `ENOENT`/`ESRCH`),
 * `'live'` if any task is running, and `'unreadable'` on non-transient errors.
 */
export function linuxProcessTasksState(pid: number | string): 'dead' | 'live' | 'unreadable' {
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return 'dead';
    return 'unreadable';
  }
  for (const tid of tasks) {
    if (!/^\d+$/.test(tid)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      return 'unreadable';
    }
    const parsed = parseLinuxProcStat(stat);
    if (parsed === null) return 'unreadable';
    if (!isLinuxDeadState(parsed.state)) return 'live';
  }
  return 'dead';
}

function linuxStartTime(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
  const parsed = parseLinuxProcStat(stat);
  if (parsed === null) throw unreadable(pid, 'malformed /proc stat');
  // An exited process left unreaped as a zombie or dead task is no longer running
  // once none of its sibling threads under /proc/<pid>/task remain live.
  if (isLinuxDeadState(parsed.state)) {
    const tasksState = linuxProcessTasksState(pid);
    if (tasksState === 'dead') return null;
    if (tasksState === 'unreadable') throw unreadable(pid, 'cannot inspect /proc task states');
  }
  return `linux:${readLinuxBootId()}:${parsed.startTicks}`;
}

const SZOMB = 5;
// struct kinfo_proc has this layout on both macOS architectures.
const KINFO_PROC_SIZE = 648;
const KINFO_PROC_STATUS_OFFSET = 36;
const KINFO_PROC_START_SECONDS_OFFSET = 0;
const LIBSYSTEM_SYMBOLS = {
  sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
} as const;

let libSystem: Library<typeof LIBSYSTEM_SYMBOLS> | undefined;

function darwinStartTime(pid: number): string | null {
  // A PID outside the signed int range could wrap to an unrelated process.
  if (pid > 0x7fffffff) return null;
  if (libSystem === undefined) {
    try {
      libSystem = dlopen('/usr/lib/libSystem.B.dylib', LIBSYSTEM_SYMBOLS);
    } catch (error) {
      throw unreadable(pid, `cannot load libSystem.B.dylib: ${(error as Error).message}`);
    }
  }

  // CTL_KERN, KERN_PROC, KERN_PROC_PID also lets us identify another user's PID.
  const mib = new Int32Array([1, 14, 1, pid]);
  const info = Buffer.alloc(KINFO_PROC_SIZE);
  const length = new BigUint64Array([BigInt(info.length)]);
  if (libSystem.symbols.sysctl(mib, mib.length, info, length, null, 0n) !== 0) {
    throw unreadable(pid, 'sysctl kern.proc.pid failed');
  }
  const bytes = Number(length[0]);
  if (bytes === 0) return null;
  if (bytes !== info.length) throw unreadable(pid, `sysctl kern.proc.pid returned ${bytes} bytes`);
  if (info.readUInt8(KINFO_PROC_STATUS_OFFSET) === SZOMB) return null;

  const start = new Date(Number(info.readBigInt64LE(KINFO_PROC_START_SECONDS_OFFSET)) * 1000);
  // Preserve the C-locale ps lstart format used in existing lock records.
  const [weekday, day, month, year, time] = start.toUTCString().replace(',', '').split(' ');
  return `darwin:${weekday} ${month} ${Number(day)} ${time} ${year}`;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;

type Kernel32 = {
  symbols: {
    OpenProcess: (access: number, inheritHandle: number, pid: number) => Pointer | null;
    GetExitCodeProcess: (process: Pointer, exitCode: Uint32Array) => number;
    GetProcessTimes: (process: Pointer, creation: BigUint64Array, exit: BigUint64Array, kernel: BigUint64Array, user: BigUint64Array) => number;
    CloseHandle: (handle: Pointer) => number;
  };
};

let kernel32: Kernel32 | undefined;

// Windows BOOL is a 4-byte int and HANDLE is pointer-sized. Each FILETIME out
// buffer is one 8-byte slot. A wrong signature ends the process with no exception.
function loadKernel32(pid: number): Kernel32 {
  if (kernel32 === undefined) {
    try {
      kernel32 = dlopen('kernel32.dll', {
        OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
        GetExitCodeProcess: { args: ['ptr', 'ptr'], returns: 'i32' },
        GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
        CloseHandle: { args: ['ptr'], returns: 'i32' },
      }) as unknown as Kernel32;
    } catch (error) {
      throw unreadable(pid, `cannot load kernel32.dll: ${(error as Error).message}`);
    }
  }
  return kernel32;
}

function windowsStartTime(pid: number): string | null {
  const { symbols } = loadKernel32(pid);
  // GetLastError is thread state that the runtime can change between two FFI
  // calls, so the absence of the PID comes from the process probe instead.
  const handle = symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === null) {
    if (!processExists(pid)) return null;
    throw unreadable(pid, 'OpenProcess failed for a live process');
  }
  try {
    // An exited process stays openable while another handle holds its object.
    const exitCode = new Uint32Array(1);
    if (symbols.GetExitCodeProcess(handle, exitCode) === 0) throw unreadable(pid, 'GetExitCodeProcess failed');
    if (exitCode[0] !== STILL_ACTIVE) return null;
    const creation = new BigUint64Array(1);
    if (symbols.GetProcessTimes(handle, creation, new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1)) === 0) {
      throw unreadable(pid, 'GetProcessTimes failed');
    }
    return `win32:${creation[0]}`;
  } finally {
    symbols.CloseHandle(handle);
  }
}

/**
 * Read the start time of the process that has this PID from the OS process
 * table. The value is opaque: two reads are equal only when they name the same
 * process instance.
 *
 * A PID names one process only while it runs. After the process exits, the OS
 * can give the number to a new process. The kernel records the start time when
 * it creates the process, and no process can change it, so a reused PID has a
 * different start time:
 * - linux: field 22 of /proc/<pid>/stat (clock ticks after boot), with the boot
 *   ID, because the tick count starts again at each boot.
 * - darwin: `sysctl kern.proc.pid` reads `p_starttime` in seconds. Format the
 *   result in UTC to match the recorded `ps -o lstart` value. Darwin gives PIDs
 *   in sequence, so a reuse in one second needs the PID range to wrap in that second.
 * - win32: the creation time from kernel32 GetProcessTimes, as a UTC FILETIME
 *   in 100 ns units. The value equals the earlier
 *   Process.StartTime.ToFileTimeUtc() value, so recorded owners stay valid.
 *
 * Returns null for an absent or exited process. Throws when the table cannot be read.
 */
export function readProcessStartTime(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`invalid process id: ${pid}`);
  if (process.platform === 'linux') return linuxStartTime(pid);
  if (process.platform === 'darwin') return darwinStartTime(pid);
  if (process.platform === 'win32') return windowsStartTime(pid);
  throw unreadable(pid, `unsupported platform ${process.platform}`);
}

/** The start time of this process; read from the OS once per process. */
export function currentProcessStartTime(): string {
  if (ownStartTime === undefined) {
    const value = readProcessStartTime(process.pid);
    if (value === null) throw unreadable(process.pid, 'the current process is not in the process table');
    ownStartTime = value;
  }
  return ownStartTime;
}
