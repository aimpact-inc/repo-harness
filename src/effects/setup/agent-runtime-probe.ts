// Agent runtime installation probe (G9). It runs in the setup collector's
// probe child, never in the `operator serve` event loop: OAR's installation
// probes start each runtime's executable.
//
// Per-runtime entries supply OAR's default probes without loading its root.
// Mister Morph still needs the community entry. Cursor construction leaves
// its SDK loader unused; probing it and Pi Durable requires host packages.

import type { InstallationProbe, InstallationSnapshot } from '@botiverse/oar/browser';
import { createMorphRuntime } from '@botiverse/oar/community';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import { claudeRuntime } from '@botiverse/oar/runtimes/claude';
import { codebuddyRuntime } from '@botiverse/oar/runtimes/codebuddy';
import { codexRuntime } from '@botiverse/oar/runtimes/codex';
import { createCursorRuntime } from '@botiverse/oar/runtimes/cursor';
import { devinRuntime } from '@botiverse/oar/runtimes/devin';
import { dshRuntime } from '@botiverse/oar/runtimes/dsh';
import { factoryRuntime } from '@botiverse/oar/runtimes/factory';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';
import { kimiRuntime } from '@botiverse/oar/runtimes/kimi';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { piRuntime } from '@botiverse/oar/runtimes/pi';
import { qoderRuntime } from '@botiverse/oar/runtimes/qoder';
import { qwenRuntime } from '@botiverse/oar/runtimes/qwen';

import { AGY_DISABLE_AUTO_UPDATE_ENV, AGY_GATEWAY_ENV_PREFIX, AGY_GATEWAY_ENV_VARS } from '../../core/board/seat-launch-runtimes';
import { publicAgentConfigText } from '../../core/operator/agent-config';
import type { AgentRuntimeGroup, AgentRuntimeInstallationV1, AgentRuntimeProbeEntryV1, AgentRuntimeProbeV1 } from '../../core/board/agents-settings';

const PROBE_TIMEOUT_MS = 15_000;
const CURSOR_SDK_PACKAGE = '@cursor/sdk';

export interface ProbedRuntime {
  readonly id: string;
  readonly group: AgentRuntimeGroup;
  readonly installation?: InstallationProbe;
}

/** A runtime OAR builds only from an optional package that the host installs. */
export interface HostDependencyRuntime {
  readonly id: string;
  readonly package: string;
  /** The probe to run once the package resolves; null when the runtime also needs host-owned storage. */
  readonly installation: InstallationProbe | null;
}

export const HOST_DEPENDENCY_RUNTIMES: readonly HostDependencyRuntime[] = Object.freeze([
  { id: 'cursor', package: CURSOR_SDK_PACKAGE, installation: createCursorRuntime({ sdk: () => import(CURSOR_SDK_PACKAGE) }).installation },
  { id: 'pi-durable', package: '@earendil-works/pi-durable', installation: null },
]);

/**
 * Setup probes pin Antigravity's own environment: OAR keeps an inherited
 * `AGY_CLI_DISABLE_AUTO_UPDATE` (an exported `false` re-enables agy's detached
 * background updater), and a Setup child passes no vendor key or `AGY_LLM_GATEWAY_*`
 * override to a runtime CLI (#3970).
 */
const ANTIGRAVITY_PROBE_ENV: Readonly<Record<string, string | null>> = {
  [AGY_DISABLE_AUTO_UPDATE_ENV]: 'true',
  GEMINI_API_KEY: null,
  GOOGLE_API_KEY: null,
  ...Object.fromEntries(AGY_GATEWAY_ENV_VARS.map(key => [key, null] as const)),
};

/** The Antigravity entry: OAR's installation probe under the pinned setup environment. */
function antigravityProbe(): ProbedRuntime {
  const installation = antigravityRuntime.installation;
  return {
    id: antigravityRuntime.id,
    group: 'default',
    installation: (options) => {
      const gatewayNulls = Object.fromEntries(
        [...Object.keys(process.env), ...Object.keys(options?.env ?? {})]
          .filter(key => key.startsWith(AGY_GATEWAY_ENV_PREFIX))
          .map(key => [key, null] as const),
      );
      return installation({ ...options, env: { ...options?.env, ...gatewayNulls, ...ANTIGRAVITY_PROBE_ENV } });
    },
  };
}

export function registryRuntimes(): readonly ProbedRuntime[] {
  return [
    antigravityProbe(),
    ...[claudeRuntime, codexRuntime, codebuddyRuntime, devinRuntime, dshRuntime, factoryRuntime,
      grokRuntime, kimiRuntime, opencodeRuntime, piRuntime, qwenRuntime, qoderRuntime]
      .map(runtime => ({ id: runtime.id, group: 'default' as const, installation: runtime.installation })),
    ...[createMorphRuntime()].map(runtime => ({ id: runtime.id, group: 'community' as const, installation: runtime.installation })),
  ];
}

function packageResolves(name: string): boolean {
  try {
    import.meta.resolve(name);
    return true;
  } catch {
    return false;
  }
}

/** The command path and shadowed copies stay private; free text passes the public filter. */
export function publicInstallation(snapshot: InstallationSnapshot): AgentRuntimeInstallationV1 {
  if (snapshot.kind === 'available') {
    const version = snapshot.via === 'executable' && snapshot.version !== undefined ? publicAgentConfigText(snapshot.version) : null;
    return { kind: 'available', via: snapshot.via, version };
  }
  if (snapshot.kind === 'unsupported') return { kind: 'unsupported', reason: publicAgentConfigText(snapshot.reason) };
  return { kind: 'not_found' };
}

async function runProbe(probe: InstallationProbe, timeoutMs: number): Promise<AgentRuntimeInstallationV1> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AgentRuntimeInstallationV1>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ kind: 'probe_failed' }), timeoutMs);
  });
  try {
    return await Promise.race([probe().then(publicInstallation, (): AgentRuntimeInstallationV1 => ({ kind: 'probe_failed' })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AgentRuntimeProbeOptions {
  readonly runtimes?: readonly ProbedRuntime[];
  readonly host_dependencies?: readonly HostDependencyRuntime[];
  readonly package_resolves?: (name: string) => boolean;
  readonly timeout_ms?: number;
  readonly now?: () => number;
}

export async function probeAgentRuntimes(options: AgentRuntimeProbeOptions = {}): Promise<AgentRuntimeProbeV1> {
  const timeoutMs = options.timeout_ms ?? PROBE_TIMEOUT_MS;
  const resolves = options.package_resolves ?? packageResolves;
  const registered = await Promise.all((options.runtimes ?? registryRuntimes()).map(async (runtime): Promise<AgentRuntimeProbeEntryV1> => ({
    id: runtime.id,
    group: runtime.group,
    installation: runtime.installation === undefined ? { kind: 'probe_failed' } : await runProbe(runtime.installation, timeoutMs),
  })));
  const dependent = await Promise.all((options.host_dependencies ?? HOST_DEPENDENCY_RUNTIMES).map(async (runtime): Promise<AgentRuntimeProbeEntryV1> => ({
    id: runtime.id,
    group: 'host_dependency',
    installation: !resolves(runtime.package) ? { kind: 'dependency_missing', package: runtime.package }
      : runtime.installation === null ? { kind: 'host_setup_required' }
        : await runProbe(runtime.installation, timeoutMs),
  })));
  return {
    protocol: 1,
    kind: 'agent_runtime_probe',
    collected_at: new Date((options.now ?? Date.now)()).toISOString(),
    entries: [...registered, ...dependent],
  };
}
