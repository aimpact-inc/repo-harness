/**
 * The machines that the owner can work on: this one with its load, and the ones that Herdr has added. The report is a
 * reading, not a grant: dispatch runs only on this machine today.
 */
import { isRecord } from '../evidence/is-record';
import { HERDR_MACHINE_STATES, type HerdrMachineState } from '../terminal/herdr-machine-state';

export const MACHINES_PROTOCOL = 'repo-harness.machines.v1' as const;
export const OPERATOR_MACHINES_PATH = '/api/v1/machines' as const;

export interface ResourceUse { readonly used_bytes: number; readonly total_bytes: number }

export interface LocalMachine {
  readonly host: string;
  readonly cpu: string | null;
  readonly cores: number;
  /** Null when the operating system gave no reading. */
  readonly cpu_percent: number | null;
  readonly memory: ResourceUse | null;
  /** The volume of the home directory. */
  readonly disk: ResourceUse | null;
  /** Live repo-harness seats; null when Herdr cannot be read. */
  readonly seats: number | null;
}

export interface RemoteMachine {
  readonly name: string;
  readonly host: string;
  readonly state: HerdrMachineState;
  readonly version: string;
  /** Since when it is not connected. */
  readonly since: string | null;
  readonly seats: number;
}

/** `missing`: no `hc` command on this machine. `unreadable`: it gave an error, no answer in time or an unknown form. */
export type HerdrMachines =
  | { readonly state: 'ready'; readonly machines: readonly RemoteMachine[] }
  | { readonly state: 'missing' | 'unreadable' };

export interface MachinesReport {
  readonly protocol: typeof MACHINES_PROTOCOL;
  readonly read_at: string;
  readonly local: LocalMachine;
  readonly herdr: HerdrMachines;
}

export function decodeMachinesReport(value: unknown): MachinesReport {
  const object = (entry: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (!isRecord(entry) || Object.keys(entry).length !== keys.length || keys.some(key => !Object.hasOwn(entry, key))) {
      throw new Error('Invalid machines report fields');
    }
    return entry;
  };
  const expectValid = (valid: boolean): void => { if (!valid) throw new Error('Invalid machines report value'); };
  const string = (entry: unknown) => typeof entry === 'string';
  const count = (entry: unknown) => Number.isSafeInteger(entry) && (entry as number) >= 0;
  const use = (entry: unknown): void => {
    if (entry === null) return;
    const row = object(entry, ['used_bytes', 'total_bytes']);
    expectValid(count(row.used_bytes) && count(row.total_bytes) && (row.used_bytes as number) <= (row.total_bytes as number));
  };
  const report = object(value, ['protocol', 'read_at', 'local', 'herdr']);
  expectValid(report.protocol === MACHINES_PROTOCOL && string(report.read_at));
  const local = object(report.local, ['host', 'cpu', 'cores', 'cpu_percent', 'memory', 'disk', 'seats']);
  const percent = local.cpu_percent;
  expectValid(string(local.host) && (local.cpu === null || string(local.cpu)) && count(local.cores)
    && (percent === null || (typeof percent === 'number' && percent >= 0 && percent <= 100))
    && (local.seats === null || count(local.seats)));
  use(local.memory);
  use(local.disk);
  expectValid(isRecord(report.herdr));
  if ((report.herdr as Record<string, unknown>).state !== 'ready') {
    const herdr = object(report.herdr, ['state']);
    expectValid(herdr.state === 'missing' || herdr.state === 'unreadable');
    return value as MachinesReport;
  }
  const herdr = object(report.herdr, ['state', 'machines']);
  expectValid(Array.isArray(herdr.machines));
  for (const entry of herdr.machines as unknown[]) {
    const machine = object(entry, ['name', 'host', 'state', 'version', 'since', 'seats']);
    expectValid(string(machine.name) && string(machine.host) && string(machine.version) && count(machine.seats)
      && HERDR_MACHINE_STATES.some(state => state === machine.state) && (machine.since === null || string(machine.since)));
  }
  return value as MachinesReport;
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

/** The used bytes of a Linux `/proc/meminfo`: what a new program cannot get. */
export function usedMemoryFromMeminfo(text: string): number | null {
  const kib = (label: string) => {
    const match = new RegExp(`^${label}:\\s+(\\d+) kB$`, 'mu').exec(text);
    return match === null ? null : Number(match[1]);
  };
  const total = kib('MemTotal');
  const available = kib('MemAvailable');
  return total === null || available === null ? null : Math.max(0, total - available) * 1024;
}
