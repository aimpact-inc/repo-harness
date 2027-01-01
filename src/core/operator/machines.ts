/**
 * The machines that the owner can work on: this one, and the ones that Herdr has added, each with its load. The report is
 * a reading, not a grant: dispatch runs only on this machine today.
 */
import { isRecord } from '../evidence/is-record';
import { HC_MACHINE_NAME, HERDR_MACHINE_STATES, type HerdrMachineState } from '../terminal/herdr-machine-state';
import type { MachineLoad } from '../terminal/machine-load';

export const MACHINES_PROTOCOL = 'repo-harness.machines.v1' as const;
export const OPERATOR_MACHINES_PATH = '/api/v1/machines' as const;
export const OPERATOR_MACHINE_LOAD_ROUTE = /^\/api\/v1\/machines\/([^/]+)\/load$/u;
export const MACHINE_LOAD_PROTOCOL = 'repo-harness.machine-load.v1' as const;

/** A load and when it was read. */
export interface MachineReading extends MachineLoad { readonly read_at: string }

export interface LocalMachine extends MachineLoad {
  readonly host: string;
  readonly cpu: string | null;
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
  /** The last reading since the service started; null before the first one. */
  readonly load: MachineReading | null;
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

/** One new reading of one machine that Herdr has added. `reading` is null when it gave none. */
export interface MachineLoadAnswer {
  readonly protocol: typeof MACHINE_LOAD_PROTOCOL;
  readonly name: string;
  readonly reading: MachineReading | null;
}

export const machineLoadPath = (name: string): string => `${OPERATOR_MACHINES_PATH}/${name}/load`;

/** The machine name of a load path, or null when it is not a name that hc accepts. */
export function machineNameOf(segment: string): string | null {
  return HC_MACHINE_NAME.test(segment) ? segment : null;
}

function object(entry: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(entry) || Object.keys(entry).length !== keys.length || keys.some(key => !Object.hasOwn(entry, key))) {
    throw new Error('Invalid machines report fields');
  }
  return entry;
}
const expectValid = (valid: boolean): void => { if (!valid) throw new Error('Invalid machines report value'); };
const string = (entry: unknown) => typeof entry === 'string';
const count = (entry: unknown) => Number.isSafeInteger(entry) && (entry as number) >= 0;

const LOAD_KEYS = ['cores', 'cpu_percent', 'memory', 'disk'] as const;

function expectLoad(row: Record<string, unknown>): void {
  const percent = row.cpu_percent;
  expectValid((row.cores === null || count(row.cores))
    && (percent === null || (typeof percent === 'number' && percent >= 0 && percent <= 100)));
  for (const entry of [row.memory, row.disk]) {
    if (entry === null) continue;
    const use = object(entry, ['used_bytes', 'total_bytes']);
    expectValid(count(use.used_bytes) && count(use.total_bytes) && (use.used_bytes as number) <= (use.total_bytes as number));
  }
}

function expectReading(entry: unknown): void {
  if (entry === null) return;
  const row = object(entry, [...LOAD_KEYS, 'read_at']);
  expectValid(string(row.read_at));
  expectLoad(row);
}

export function decodeMachineLoadAnswer(value: unknown): MachineLoadAnswer {
  const answer = object(value, ['protocol', 'name', 'reading']);
  expectValid(answer.protocol === MACHINE_LOAD_PROTOCOL && string(answer.name));
  expectReading(answer.reading);
  return value as MachineLoadAnswer;
}

export function decodeMachinesReport(value: unknown): MachinesReport {
  const report = object(value, ['protocol', 'read_at', 'local', 'herdr']);
  expectValid(report.protocol === MACHINES_PROTOCOL && string(report.read_at));
  const local = object(report.local, [...LOAD_KEYS, 'host', 'cpu', 'seats']);
  expectValid(string(local.host) && (local.cpu === null || string(local.cpu)) && (local.seats === null || count(local.seats)));
  expectLoad(local);
  expectValid(isRecord(report.herdr));
  if ((report.herdr as Record<string, unknown>).state !== 'ready') {
    const herdr = object(report.herdr, ['state']);
    expectValid(herdr.state === 'missing' || herdr.state === 'unreadable');
    return value as MachinesReport;
  }
  const herdr = object(report.herdr, ['state', 'machines']);
  expectValid(Array.isArray(herdr.machines));
  for (const entry of herdr.machines as unknown[]) {
    const machine = object(entry, ['name', 'host', 'state', 'version', 'since', 'seats', 'load']);
    expectValid(string(machine.name) && string(machine.host) && string(machine.version) && count(machine.seats)
      && HERDR_MACHINE_STATES.some(state => state === machine.state) && (machine.since === null || string(machine.since)));
    expectReading(machine.load);
  }
  return value as MachinesReport;
}
