// Agent runtime installation probe (G9). It runs in the setup collector's
// probe child, never in the `operator serve` event loop: a runtime probe starts
// the executable that a seat would launch.

import type { AgentRuntimeGroup, AgentRuntimeInstallationV1, AgentRuntimeProbeEntryV1, AgentRuntimeProbeV1 } from '../../core/board/seats-dispatch/agents-settings';
import { SEAT_RUNTIMES, seatHostId, type SeatRuntime } from '../../core/board/seats-settings';
import { publicAgentConfigText } from '../../core/operator/agent-config';
import { agyProbeEnvOverlay } from '../board/seats-catalog';
import { readAgyInstallation, runHostProbe } from '../board/host-catalog-reader';
import { piExecutable } from '../pi-executable';
import { resolveWindowsPathCommand } from '../process-windows-launcher.mjs';
import { withoutSeatMailboxKey } from '../../core/board/seats-dispatch/seat-reset';

const PROBE_TIMEOUT_MS = 15_000;

export interface RuntimeProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export type RuntimeInstallationSnapshot =
  | { readonly kind: 'available'; readonly via: 'executable'; readonly command?: string; readonly version?: string; readonly shadowed?: readonly string[] }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'probe_failed' };

export type InstallationProbe = (options?: RuntimeProbeOptions) => Promise<RuntimeInstallationSnapshot> | RuntimeInstallationSnapshot;

export interface ProbedRuntime {
  readonly id: string;
  readonly group: AgentRuntimeGroup;
  readonly installation?: InstallationProbe;
}

function sessionEnvironment(overlay?: Readonly<Record<string, string | null | undefined>>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...withoutSeatMailboxKey(process.env) };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (process.platform === 'win32') {
      for (const name of Object.keys(environment)) {
        if (name.toUpperCase() === key.toUpperCase()) delete environment[name];
      }
    }
    if (value === null || value === undefined) delete environment[key];
    else environment[key] = value;
  }
  return environment;
}

/** The seat runtime resolver: native PATH lookup, the shared Windows launcher, or Pi's package-aware resolver. */
function resolveRuntimeCommand(runtime: SeatRuntime, env: NodeJS.ProcessEnv): string | null {
  if (runtime === 'pi') return piExecutable(env);
  if (process.platform !== 'win32') return Bun.which(runtime, { PATH: env.PATH ?? '' });
  const target = resolveWindowsPathCommand(runtime, { env, platform: process.platform });
  if (target === null) return null;
  return target.launchError === null && target.args.length === 0 ? target.command : target.path;
}

function remainingMs(deadline: number): number {
  const remaining = Math.ceil(deadline - Date.now());
  if (remaining <= 0) throw new Error('Runtime probe timed out');
  return remaining;
}

async function readRuntimeVersion(command: string, env: NodeJS.ProcessEnv, deadline: number): Promise<string | null> {
  const result = await runHostProbe(command, ['--version'], { env }, remainingMs(deadline));
  if (result.status === null) throw new Error('Runtime version probe failed');
  if (result.status !== 0) return null;
  const version = result.stdout.trim().split(/\r?\n/u)[0]?.trim();
  return version === undefined || version === '' ? null : version;
}

async function probeAntigravity(options: RuntimeProbeOptions): Promise<RuntimeInstallationSnapshot> {
  const env = sessionEnvironment({ ...(options.env ?? {}), ...agyProbeEnvOverlay(options.env) });
  const result = await readAgyInstallation({ env });
  if (result.kind === 'available') return result;
  if (result.kind === 'not_found') return { kind: 'not_found' };
  if (result.kind === 'unsupported') return { kind: 'unsupported', reason: 'Antigravity CLI is not a supported installation' };
  throw new Error('Antigravity probe failed');
}

async function probeSeatRuntime(runtime: SeatRuntime, options: RuntimeProbeOptions = {}): Promise<RuntimeInstallationSnapshot> {
  const deadline = Date.now() + (options.timeoutMs ?? PROBE_TIMEOUT_MS);
  if (runtime === 'agy') return probeAntigravity(options);
  const env = sessionEnvironment(options.env);
  const command = resolveRuntimeCommand(runtime, env);
  if (command === null) return { kind: 'not_found' };
  const version = await readRuntimeVersion(command, env, deadline);
  return { kind: 'available', via: 'executable', command, ...(version === null ? {} : { version }) };
}

export function registryRuntimes(): readonly ProbedRuntime[] {
  return SEAT_RUNTIMES.map(runtime => ({
    id: seatHostId(runtime),
    group: 'default' as const,
    installation: (options?: RuntimeProbeOptions) => probeSeatRuntime(runtime, options),
  }));
}

/** The command path and shadowed copies stay private; free text passes the public filter. */
export function publicInstallation(snapshot: RuntimeInstallationSnapshot): AgentRuntimeInstallationV1 {
  if (snapshot.kind === 'available') {
    return { kind: 'available', via: 'executable', version: snapshot.version === undefined ? null : publicAgentConfigText(snapshot.version) };
  }
  if (snapshot.kind === 'unsupported') return { kind: 'unsupported', reason: publicAgentConfigText(snapshot.reason) };
  if (snapshot.kind === 'probe_failed') return { kind: 'probe_failed' };
  return { kind: 'not_found' };
}

async function runProbe(probe: InstallationProbe, timeoutMs: number): Promise<AgentRuntimeInstallationV1> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AgentRuntimeInstallationV1>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ kind: 'probe_failed' }), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => probe({ timeoutMs })).then(publicInstallation, (): AgentRuntimeInstallationV1 => ({ kind: 'probe_failed' })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AgentRuntimeProbeOptions {
  readonly runtimes?: readonly ProbedRuntime[];
  readonly timeout_ms?: number;
  readonly now?: () => number;
}

export async function probeAgentRuntimes(options: AgentRuntimeProbeOptions = {}): Promise<AgentRuntimeProbeV1> {
  const timeoutMs = options.timeout_ms ?? PROBE_TIMEOUT_MS;
  const entries = await Promise.all((options.runtimes ?? registryRuntimes()).map(async (runtime): Promise<AgentRuntimeProbeEntryV1> => ({
    id: runtime.id,
    group: runtime.group,
    installation: runtime.installation === undefined ? { kind: 'probe_failed' } : await runProbe(runtime.installation, timeoutMs),
  })));
  return {
    protocol: 1,
    kind: 'agent_runtime_probe',
    collected_at: new Date((options.now ?? Date.now)()).toISOString(),
    entries,
  };
}
