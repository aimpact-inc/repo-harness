import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, homedir, hostname, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MACHINES_PROTOCOL, usedMemoryFromMeminfo, usedMemoryFromVmStat,
  type HerdrMachines, type MachinesReport, type ResourceUse,
} from '../../core/operator/machines';
import { HerdrCoreError, hcMachinesAsync, type HcMachines } from '../terminal/herdr-core';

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
async function usedMemory(platform: NodeJS.Platform): Promise<number | null> {
  if (platform === 'linux') return usedMemoryFromMeminfo(await readFile('/proc/meminfo', 'utf8'));
  if (platform !== 'darwin') return totalmem() - freemem();
  return new Promise(resolve => {
    execFile('/usr/bin/vm_stat', { timeout: VM_STAT_TIMEOUT_MS, encoding: 'utf8' },
      (error, stdout) => resolve(error === null ? usedMemoryFromVmStat(stdout) : null));
  });
}

async function memoryUse(platform: NodeJS.Platform): Promise<ResourceUse | null> {
  const used = await usedMemory(platform).catch(() => null);
  return used === null ? null : { used_bytes: Math.min(used, totalmem()), total_bytes: totalmem() };
}

async function diskUse(): Promise<ResourceUse | null> {
  const volume = await statfs(homedir()).catch(() => null);
  if (volume === null) return null;
  const total = volume.blocks * volume.bsize;
  return { used_bytes: Math.max(0, total - volume.bavail * volume.bsize), total_bytes: total };
}

async function readHerdr(env: NodeJS.ProcessEnv): Promise<HcMachines | 'missing' | 'unreadable'> {
  try {
    return await hcMachinesAsync({ env });
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    return error.reason === 'missing' ? 'missing' : 'unreadable';
  }
}

/** One reading of this machine and of the machines that Herdr has added. It runs nothing on another machine. */
export async function readMachinesReport(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<MachinesReport> {
  const [percent, memory, disk, read] = await Promise.all([cpuPercent(), memoryUse(platform), diskUse(), readHerdr(env)]);
  const herdr: HerdrMachines = typeof read === 'string' ? { state: read } : {
    state: 'ready',
    machines: read.machines.map(({ since_ms, ...machine }) => ({
      ...machine, since: since_ms === null ? null : new Date(since_ms).toISOString(),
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
