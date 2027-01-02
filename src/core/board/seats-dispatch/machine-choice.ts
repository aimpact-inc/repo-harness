import type { MachineLoad } from '../../terminal/machine-load';

/** One machine that can take a worker: this one (`name` null), or one that Herdr has added. */
export interface MachineCandidate {
  readonly name: string | null;
  /** Null when the machine gave no reading. */
  readonly load: MachineLoad | null;
  /** Why rh on that machine cannot take the work; null when it can. */
  readonly refusal: string | null;
}

export interface MachineRanking {
  /** Best first. */
  readonly ranked: readonly (string | null)[];
  readonly excluded: readonly { readonly name: string | null; readonly reason: string }[];
}

/** A build of a worktree with its dependencies needs this much. */
const MIN_FREE_DISK_BYTES = 10 * 1024 ** 3;
const MIN_FREE_MEMORY_SHARE = 0.1;
const BUSY_CPU_PERCENT = 90;
/** This machine keeps the work when no other has clearly more free memory. */
const LOCAL_MARGIN = 0.1;

function loadRefusal(load: MachineLoad | null): string | null {
  if (load === null || load.memory === null || load.disk === null) return 'gave no memory and disk reading';
  if (load.memory.total_bytes - load.memory.used_bytes < load.memory.total_bytes * MIN_FREE_MEMORY_SHARE) return 'less than 10% of its memory is free';
  if (load.disk.total_bytes - load.disk.used_bytes < MIN_FREE_DISK_BYTES) return 'less than 10 GiB of its disk is free';
  return null;
}

/** The order in which `rh board dispatch --machine auto` asks the machines: a busy CPU goes last, then the most free memory goes first. */
export function rankMachines(candidates: readonly MachineCandidate[]): MachineRanking {
  const excluded: { name: string | null; reason: string }[] = [];
  const usable: { name: string | null; busy: boolean; free: number }[] = [];
  for (const { name, load, refusal } of candidates) {
    const reason = refusal ?? loadRefusal(load);
    if (reason !== null) { excluded.push({ name, reason }); continue; }
    const memory = load!.memory!;
    usable.push({ name, busy: (load!.cpu_percent ?? 0) >= BUSY_CPU_PERCENT, free: memory.total_bytes - memory.used_bytes });
  }
  usable.sort((a, b) => Number(a.busy) - Number(b.busy) || b.free - a.free);
  const local = usable.findIndex(machine => machine.name === null);
  const best = usable[0];
  if (local > 0 && usable[local]!.busy === best!.busy && usable[local]!.free >= best!.free * (1 - LOCAL_MARGIN)) {
    usable.unshift(...usable.splice(local, 1));
  }
  return { ranked: usable.map(machine => machine.name), excluded };
}
