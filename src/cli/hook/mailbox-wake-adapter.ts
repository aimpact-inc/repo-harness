import { spawnSync } from 'node:child_process';
import type { WakeMode, WakeReason, WakeRoute } from './mailbox-wake';

export interface WakeSpawnResult {
  readonly status: number | null;
  readonly errorCode?: string;
}

export type WakeSpawn = (argv: readonly string[], env: NodeJS.ProcessEnv) => WakeSpawnResult;

export type WakeAdapterOutcome =
  | { readonly mode: 'native' | 'herdr_fallback'; readonly outcome: 'submitted'; readonly argv: readonly string[] }
  | { readonly mode: 'native'; readonly outcome: 'delegated'; readonly transport: 'extension_send_message' }
  | { readonly mode: 'native' | 'herdr_fallback'; readonly outcome: 'failed'; readonly argv: readonly string[] }
  | { readonly mode: 'native' | 'herdr_fallback'; readonly outcome: 'unknown'; readonly argv: readonly string[] }
  | { readonly mode: 'unavailable'; readonly outcome: 'unavailable'; readonly reason: WakeReason };

export interface WakeAdapterOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn?: WakeSpawn;
  readonly timeoutMs?: number;
}

function defaultSpawn(timeoutMs: number): WakeSpawn {
  return (argv, env) => {
    const [command, ...args] = argv;
    if (command === undefined) return { status: null, errorCode: 'ENOENT' };
    const result = spawnSync(command, args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: 'ignore',
    });
    if (result.error !== undefined) return { status: null, errorCode: (result.error as NodeJS.ErrnoException).code ?? 'spawn_failed' };
    if (result.signal !== null) return { status: null, errorCode: 'timeout' };
    return { status: result.status };
  };
}

/**
 * Run one wake route. An explicit submit failure returns `failed` for retry; a
 * timeout or missing process leaves the submission outcome unknown. The
 * A0-open hosts only reach the Herdr fallback with their recorded reason.
 */
export function runWakeAdapter(route: WakeRoute, options: WakeAdapterOptions = {}): WakeAdapterOutcome {
  if (route.mode === 'unavailable') {
    return { mode: 'unavailable', outcome: 'unavailable', reason: route.reason ?? 'wake_mode_unavailable' };
  }
  if (route.transport === 'extension_send_message') {
    return { mode: 'native', outcome: 'delegated', transport: 'extension_send_message' };
  }
  const argv = route.argv;
  if (argv === undefined) {
    return { mode: 'unavailable', outcome: 'unavailable', reason: 'wake_mode_unavailable' };
  }
  const env = options.env ?? process.env;
  const spawn = options.spawn ?? defaultSpawn(options.timeoutMs ?? 10_000);
  const result = spawn(argv, env);
  if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES') {
    return { mode: 'unavailable', outcome: 'unavailable', reason: 'wake_mode_unavailable' };
  }
  if (result.errorCode === 'timeout' || result.errorCode === 'ETIMEDOUT') {
    return { mode: route.mode, outcome: 'unknown', argv };
  }
  if (result.status === 0) return { mode: route.mode, outcome: 'submitted', argv };
  if (result.status === null) return { mode: route.mode, outcome: 'unknown', argv };
  return { mode: route.mode, outcome: 'failed', argv };
}

export function recordWakeMode(mode: WakeMode, reason?: WakeReason): { readonly mode: WakeMode; readonly reason?: WakeReason } {
  return reason === undefined ? { mode } : { mode, reason };
}
