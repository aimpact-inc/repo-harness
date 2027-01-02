import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, homedir, hostname, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { mailboxClientRequestAsync } from '../board/mailbox-client';
import { readSupervisorKey } from '../board/supervisor-start';
import {
  decodeMachineLoadAnswer, decodeMachinesReport, MACHINE_LOAD_PROTOCOL, MACHINES_PROTOCOL,
  type HerdrMachines, type MachineLoadAnswer, type MachineReading, type MachinesReport,
} from '../../core/operator/machines';
import { memoryFromMeminfo, use, usedMemoryFromVmStat, type ResourceUse } from '../../core/terminal/machine-load';
import { HerdrCoreError, hcMachineLoadAsync, hcMachinesAsync, type HcMachines } from '../terminal/herdr-core';

/** The time between the two CPU readings: long enough for a stable share, short enough for a page that waits. */
const CPU_SAMPLE_MS = 300;
const VM_STAT_TIMEOUT_MS = 2_000;

function cpuTimes(): { readonly busy: number; readonly total: number } {
  let busy = 0, total = 0;
  for (const { times } of cpus()) {
    const all = times.user + times.nice + times.sys + times.irq + times.idle;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

async function cpuPercent(): Promise<number | null> {
  const before = cpuTimes();
  await delay(CPU_SAMPLE_MS);
  const after = cpuTimes();
  const total = after.total - before.total;
  return total <= 0 ? null : Math.min(100, Math.max(0, Math.round(((after.busy - before.busy) / total) * 100)));
}

/** `os.freemem` counts cached files as used on macOS and Linux, so each has its own source. */
async function memoryUse(platform: NodeJS.Platform): Promise<ResourceUse | null> {
  if (platform === 'linux') return memoryFromMeminfo(await readFile('/proc/meminfo', 'utf8').catch(() => ''));
  if (platform !== 'darwin') return use(totalmem(), totalmem() - freemem());
  const used = await new Promise<number | null>(resolve => {
    execFile('/usr/bin/vm_stat', { timeout: VM_STAT_TIMEOUT_MS, encoding: 'utf8' },
      (error, stdout) => resolve(error === null ? usedMemoryFromVmStat(stdout) : null));
  });
  return used === null ? null : use(totalmem(), used);
}

async function diskUse(): Promise<ResourceUse | null> {
  const volume = await statfs(homedir()).catch(() => null);
  if (volume === null) return null;
  const total = volume.blocks * volume.bsize;
  return use(total, total - volume.bavail * volume.bsize);
}

async function readHerdr(env: NodeJS.ProcessEnv): Promise<HcMachines | 'missing' | 'unreadable'> {
  try {
    return await hcMachinesAsync({ env });
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    return error.reason === 'missing' ? 'missing' : 'unreadable';
  }
}

/**
 * One machine for as long as each list names it with the same host. The owner can give its name to another machine:
 * that one gets a new record, so a late reading goes only to the record that started it.
 */
interface KnownMachine { readonly host: string; load: MachineReading | null; running: Promise<MachineLoadAnswer> | null }

async function readReport(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, known: Map<string, KnownMachine>): Promise<MachinesReport> {
  const [percent, memory, disk, read] = await Promise.all([cpuPercent(), memoryUse(platform), diskUse(), readHerdr(env)]);
  if (typeof read !== 'string') {
    const before = new Map(known);
    known.clear();
    for (const { name, host } of read.machines) {
      const old = before.get(name);
      known.set(name, old?.host === host ? old : { host, load: null, running: null });
    }
  }
  const herdr: HerdrMachines = typeof read === 'string' ? { state: read } : {
    state: 'ready',
    machines: read.machines.map(({ since_ms, ...machine }) => ({
      ...machine, since: since_ms === null ? null : new Date(since_ms).toISOString(), load: known.get(machine.name)?.load ?? null,
    })),
  };
  const processors = cpus();
  return {
    protocol: MACHINES_PROTOCOL,
    read_at: new Date().toISOString(),
    local: {
      host: hostname().replace(/\.local$/u, ''),
      cpu: processors[0]?.model.trim() || null,
      cores: processors.length,
      cpu_percent: percent, memory, disk,
      seats: typeof read === 'string' ? null : read.local_seats,
    },
    herdr,
  };
}

export interface MachinesReader {
  /** This machine, the machines that Herdr has added, and the last reading of each. It runs nothing on another machine. */
  readonly report: () => Promise<MachinesReport>;
  /** A new reading of one machine. */
  readonly load: (name: string) => Promise<MachineLoadAnswer>;
}

/**
 * Reads only when it is asked: no timer. It holds the last reading of each machine while the service runs, and two
 * readers of the same thing at the same time share one reading.
 */
export function createMachinesReader(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): MachinesReader {
  const known = new Map<string, KnownMachine>();
  let report: Promise<MachinesReport> | null = null;
  const readLoad = async (name: string): Promise<MachineLoadAnswer> => {
    let reading: MachineReading | null = null;
    try {
      reading = { ...await hcMachineLoadAsync(name, { env }), read_at: new Date().toISOString() };
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
    }
    return { protocol: MACHINE_LOAD_PROTOCOL, name, reading };
  };
  return {
    report: () => report ??= readReport(env, platform, known).finally(() => { report = null; }),
    load: name => {
      const machine = known.get(name);
      // No list has named it yet, so there is nothing to keep the reading for.
      if (machine === undefined) return readLoad(name);
      return machine.running ??= readLoad(name)
        .then(answer => { machine.load = answer.reading ?? machine.load; return answer; })
        .finally(() => { machine.running = null; });
    },
  };
}

/** Operator is a different process from the PM Supervisor. Use its existing
 * authenticated local socket so explicit load reads and PM reports share one
 * observation. The standalone Machines page still works before Supervisor starts.
 * Never repeat a remote read when an authenticated request has an unknown result. */
export function createOperatorMachinesReader(env: NodeJS.ProcessEnv, standalone = createMachinesReader(env),
  readKey = readSupervisorKey, request = mailboxClientRequestAsync): MachinesReader {
  async function observe<T>(operation: Readonly<Record<string, unknown>>, fallback: () => Promise<T>, decode: (raw: unknown) => T): Promise<T> {
    const key = readKey(env);
    if (key === null) return fallback();
    // Preserve the existing hc read budget (two attempts for each OS script).
    const result = await request(env, key, operation, { timeoutMs: operation.op === 'machine_load' ? 85_000 : 10_000 });
    if (result.ok) return decode(result.result);
    if (result.error === 'mailbox_daemon_unavailable' || result.error === 'machines_observation_unavailable') return fallback();
    throw new Error('machines_observation_unavailable');
  }
  return {
    report: () => observe({ op: 'machine_report' }, standalone.report, decodeMachinesReport),
    load: name => observe({ op: 'machine_load', name }, () => standalone.load(name), decodeMachineLoadAnswer),
  };
}
