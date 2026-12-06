import { parseJsonText } from '../../core/evidence/file-syntax';
import { readFileSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { runtimeId, unavailableRuntimeOverlay, type RuntimeOverlay } from '../../core/operator/runtime-status';
import { createHerdrCoreRuntimeTransport } from './herdr-runtime-source';
import { configureRuntimeSource } from './runtime-source';
import { createRuntimeStatusObserver, runtimeUnavailableReason } from './runtime-status';

/** The core is the one the server's environment selects (`HC_SESSION` / `HC_SOCKET`); it names itself by `core.id`. */
export interface HerdrCoreRuntimeConfig {
  protocol: 'repo-harness.runtime-config.v2'; kind: 'herdr-core'; source_host: string; deadline_ms: number;
}
export type RuntimeConfig = HerdrCoreRuntimeConfig;

export const DEFAULT_HERDR_CORE_RUNTIME_CONFIG: HerdrCoreRuntimeConfig = Object.freeze({
  protocol: 'repo-harness.runtime-config.v2',
  kind: 'herdr-core',
  source_host: 'local',
  deadline_ms: 2_000,
});

function readBounded(path: string): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('runtime_config_file');
  const bytes = readFileSync(path); if (bytes.length > 1024 * 1024) throw new Error('runtime_config_file');
  return bytes;
}

export function decodeRuntimeConfig(value: unknown): RuntimeConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('runtime_config_invalid');
  const v = value as Record<string, unknown>;
  if (v.protocol !== 'repo-harness.runtime-config.v2') throw new Error('runtime_config_invalid');
  // #1478: classic Herdr is retired; there is no translation of a classic config.
  if (v.kind === 'herdr') {
    throw new Error('runtime_config_classic_herdr_retired: write {"protocol":"repo-harness.runtime-config.v2","kind":"herdr-core","source_host":"<host>","deadline_ms":<ms>}');
  }
  // #4050: native capture snapshots are retired; herdr-core is the default and only runtime source.
  if (v.kind === 'native') {
    throw new Error('runtime_config_native_capture_retired: omit --runtime-status-config to use the default herdr-core source, or write {"protocol":"repo-harness.runtime-config.v2","kind":"herdr-core","source_host":"<host>","deadline_ms":<ms>}');
  }
  if (v.kind !== 'herdr-core' || Object.keys(v).sort().join() !== ['deadline_ms', 'kind', 'protocol', 'source_host'].join()) throw new Error('runtime_config_invalid');
  const source_host = runtimeId(v.source_host);
  if (!Number.isSafeInteger(v.deadline_ms) || (v.deadline_ms as number) < 1 || (v.deadline_ms as number) > 10_000) throw new Error('runtime_config_invalid');
  return { protocol: 'repo-harness.runtime-config.v2', kind: 'herdr-core', source_host, deadline_ms: v.deadline_ms as number };
}

async function startHerdrCoreRuntimeService(config: HerdrCoreRuntimeConfig, env: NodeJS.ProcessEnv = process.env) {
  let unavailable = unavailableRuntimeOverlay();
  let closed = false, pending: Promise<void> | null = null;
  let observer: ReturnType<typeof createRuntimeStatusObserver> | null = null;
  let transport: ReturnType<typeof createHerdrCoreRuntimeTransport> | null = null;
  const refresh = () => {
    if (closed) return Promise.resolve();
    if (!pending) pending = (async () => {
      try {
        // A new core (a core wipe) never matches the configured source; rebuild the source on the new core.
        if (observer && transport?.coreChanged()) { observer.stop(); transport.close(); observer = null; }
        if (!observer) {
          transport = createHerdrCoreRuntimeTransport(config.source_host, env);
          const source = await configureRuntimeSource({ source_host: config.source_host, deadline_ms: config.deadline_ms, transport: transport.transport,
            bindings: async () => [] });
          if (closed) { transport.close(); return; }
          observer = createRuntimeStatusObserver(source); await observer.start();
          const initial = observer.read();
          if (initial.observed_at === null) { unavailable = initial; observer.stop(); transport.close(); observer = null; }
        } else await observer.refresh();
      } catch (error) {
        unavailable = unavailableRuntimeOverlay(0, runtimeUnavailableReason(error));
        transport?.close(); observer?.stop(); observer = null;
      }
    })().finally(() => { pending = null; });
    return pending;
  };
  await refresh();
  const timer = setInterval(() => { void refresh(); }, 30_000); timer.unref();
  return { read: (): RuntimeOverlay => observer?.read() ?? structuredClone(unavailable),
    close: () => { closed = true; clearInterval(timer); observer?.stop(); transport?.close(); }, refresh };
}

/** Starts the default herdr-core runtime source before HTTP admission. No GET source work. */
export async function startDefaultRuntimeService(env: NodeJS.ProcessEnv = process.env) {
  return startHerdrCoreRuntimeService(DEFAULT_HERDR_CORE_RUNTIME_CONFIG, env);
}

/** Starts from explicit configuration, before HTTP admission. No GET source work. */
export async function startRuntimeService(path: string, env: NodeJS.ProcessEnv = process.env) {
  if (!isAbsolute(path)) throw new Error('runtime_config_path');
  const config = decodeRuntimeConfig(parseJsonText(readBounded(path).toString(), path));
  return startHerdrCoreRuntimeService(config, env);
}
