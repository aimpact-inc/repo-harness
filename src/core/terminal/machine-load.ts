/**
 * The load of one machine from the commands that its system has: no tool to install, and nothing that changes the
 * machine. The CPU share is one second of each system, so the numbers of two machines can be compared.
 */
export interface ResourceUse { readonly used_bytes: number; readonly total_bytes: number }

/** A null field: the system gave no reading of it. */
export interface MachineLoad {
  readonly cores: number | null;
  readonly cpu_percent: number | null;
  readonly memory: ResourceUse | null;
  /** The volume of the home directory; the system drive on Windows. */
  readonly disk: ResourceUse | null;
}

export const use = (total: number, used: number): ResourceUse =>
  ({ total_bytes: total, used_bytes: Math.min(total, Math.max(0, used)) });

/** macOS and Linux. Any other system that has a `sh`, such as Git for Windows, prints no `system` line. */
const POSIX_SCRIPT = `export LC_ALL=C
case "$(uname -s)" in
Darwin) echo system darwin; echo "cores $(sysctl -n hw.ncpu)"; echo "memory $(sysctl -n hw.memsize)"; vm_stat; top -l 2 -s 1 -n 0 | grep '^CPU usage';;
Linux) echo system linux; echo "cores $(nproc)"; cat /proc/meminfo; grep '^cpu ' /proc/stat; sleep 1; grep '^cpu ' /proc/stat;;
*) exit 0;;
esac
df -kP "$HOME" | tail -n 1`;

/** One line: cores, CPU share, memory total and free in KiB, disk total and free in bytes. An unread field is empty. */
const WINDOWS_SCRIPT = [
  "$p = @(Get-CimInstance Win32_Processor)",
  "$o = Get-CimInstance Win32_OperatingSystem",
  "$d = Get-CimInstance Win32_LogicalDisk -Filter ('DeviceID=''' + $env:SystemDrive + '''')",
  "$n = ($p | Measure-Object NumberOfLogicalProcessors -Sum).Sum",
  "$c = ($p | Measure-Object LoadPercentage -Average).Average",
  "if ($c -ne $null) { $c = [int]$c }",
  "@('system windows', $n, $c, $o.TotalVisibleMemorySize, $o.FreePhysicalMemory, $d.Size, $d.FreeSpace) -join ','",
].join('; ');

export const POSIX_LOAD_ARGV: readonly string[] = ['sh', '-c', POSIX_SCRIPT];
export const WINDOWS_LOAD_ARGV: readonly string[] = ['powershell', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT];

const first = (text: string, pattern: RegExp): number | null => {
  const match = pattern.exec(text);
  return match === null ? null : Number(match[1]);
};
const share = (busy: number, total: number): number | null =>
  total <= 0 ? null : Math.min(100, Math.max(0, Math.round((busy / total) * 100)));

/** The last of the two `top` samples: the first one counts from the start of the system. */
function darwinCpu(text: string): number | null {
  const idle = [...text.matchAll(/^CPU usage: .*?([\d.]+)% idle/gmu)];
  return idle.length < 2 ? null : share(100 - Number(idle.at(-1)![1]), 100);
}

/** The change between the two `/proc/stat` lines: user, nice, system, idle, iowait, irq, softirq, steal. */
function linuxCpu(text: string): number | null {
  const samples = [...text.matchAll(/^cpu +(\d+(?: \d+){7})/gmu)].map(match => match[1]!.split(' ').map(Number));
  if (samples.length !== 2) return null;
  const change = samples[1]!.map((value, index) => value - samples[0]![index]!);
  const total = change.reduce((sum, value) => sum + value, 0);
  return share(total - change[3]! - change[4]!, total);
}

function posixDisk(text: string): ResourceUse | null {
  const row = /\s(\d+)\s+\d+\s+(-?\d+)\s+\d+%\s+\S.*$/u.exec(text.trimEnd());
  if (row === null) return null;
  const total = Number(row[1]) * 1024;
  return use(total, total - Number(row[2]) * 1024);
}

/** The load in the output of `POSIX_LOAD_ARGV`; null when the system is not macOS or Linux. */
export function decodePosixLoad(stdout: string): MachineLoad | null {
  const system = /^system (darwin|linux)$/mu.exec(stdout)?.[1];
  if (system === undefined) return null;
  const total = first(stdout, /^memory (\d+)$/mu), used = usedMemoryFromVmStat(stdout);
  return {
    cores: first(stdout, /^cores (\d+)$/mu),
    cpu_percent: system === 'darwin' ? darwinCpu(stdout) : linuxCpu(stdout),
    memory: system === 'linux' ? memoryFromMeminfo(stdout) : total === null || used === null ? null : use(total, used),
    disk: posixDisk(stdout),
  };
}

/** The load in the output of `WINDOWS_LOAD_ARGV`; null when it has another form. */
export function decodeWindowsLoad(stdout: string): MachineLoad | null {
  const row = /^system windows,(\d*),(\d*),(\d*),(\d*),(\d*),(\d*)\s*$/mu.exec(stdout);
  if (row === null) return null;
  const [cores, cpu, memoryTotal, memoryFree, diskTotal, diskFree] = row.slice(1).map(text => (text === '' ? null : Number(text)));
  const left = (total: number | null | undefined, free: number | null | undefined, unit: number) =>
    total == null || free == null ? null : use(total * unit, (total - free) * unit);
  return {
    cores: cores ?? null, cpu_percent: cpu == null ? null : share(cpu, 100),
    memory: left(memoryTotal, memoryFree, 1024), disk: left(diskTotal, diskFree, 1),
  };
}

/** The used bytes as Activity Monitor counts them: app memory, wired and compressed. Null when `vm_stat` has another form. */
export function usedMemoryFromVmStat(stdout: string): number | null {
  const size = /page size of (\d+) bytes/u.exec(stdout);
  const pages = (label: string) => {
    const match = new RegExp(`^"?${label}"?:\\s+(\\d+)\\.?$`, 'mu').exec(stdout);
    return match === null ? null : Number(match[1]);
  };
  const anonymous = pages('Anonymous pages');
  const purgeable = pages('Pages purgeable');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor');
  if (size === null || anonymous === null || purgeable === null || wired === null || compressed === null) return null;
  return (Math.max(0, anonymous - purgeable) + wired + compressed) * Number(size[1]);
}

/** The use of a Linux `/proc/meminfo`: used is what a new program cannot get. */
export function memoryFromMeminfo(text: string): ResourceUse | null {
  const kib = (label: string) => {
    const match = new RegExp(`^${label}:\\s+(\\d+) kB$`, 'mu').exec(text);
    return match === null ? null : Number(match[1]);
  };
  const total = kib('MemTotal');
  const available = kib('MemAvailable');
  return total === null || available === null ? null : use(total * 1024, (total - available) * 1024);
}
