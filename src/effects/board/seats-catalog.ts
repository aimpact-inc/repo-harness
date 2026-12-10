import type { ExecutableInstallation } from '@botiverse/oar/browser';
import type { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { AGY_DISABLE_AUTO_UPDATE_ENV, AGY_GATEWAY_ENV_PREFIX, AGY_GATEWAY_ENV_VARS } from '../../core/board/seats-dispatch/seat-launch-runtimes';
import { catalogProbeModelIds, emptySeatPoolProbe, type SeatPoolProbe } from '../../core/board/seats-dispatch/seat-pool';
import { seatModelShapeValid, type AgyCatalogModel } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { resolveWindowsPathCommand } from '../process-windows-launcher.mjs';

export const SEAT_POOL_MEMBER_MS = 15_000;
// Codex installation can run both a readiness and a version check. Leave time for OAR to close its processes.
export const SEAT_POOL_CHILD_MS = 120_000;
export const AGY_CATALOG_CHILD_MS = 60_000;
export const AGY_CATALOG_CHILD_ARG = '--agy-catalog';
export const CATALOG_RUNTIMES = ['claude', 'codex'] as const;

export type AgyProbe =
  | { readonly kind: 'available'; readonly installation: ExecutableInstallation; readonly models: readonly AgyCatalogModel[] }
  | { readonly kind: 'not_installed' | 'unsupported' | 'signed_out' | 'catalog_unknown' | 'unknown' };

export interface SeatPoolSnapshot {
  readonly probes: readonly SeatPoolProbe[];
  readonly agy_probe?: AgyProbe;
}

/** The proxy spellings that undici and the Go child read, in both cases a shell may export. */
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const;
const PROXY_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const NO_PROXY_ENV = ['NO_PROXY', 'no_proxy'] as const;
/** A CA, XDG or D-Bus location that the native CLI reads from the operator's session as written. */
const LOCATION_ENV = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

/**
 * The raw value only when the scheme is allowed, a host is present, and no raw delimiter can carry a token or a path
 * that `URL` would normalize away.
 */
function credentialFreeUrl(value: string, protocols: ReadonlySet<string>): string | undefined {
  if (value === '' || /[\s\p{Cc}?#]/u.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (!protocols.has(url.protocol) || url.hostname === '' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
  const afterScheme = value.slice(url.protocol.length);
  if (!afterScheme.startsWith('//')) return undefined;
  const slash = afterScheme.indexOf('/', 2);
  if (afterScheme.slice(2, slash === -1 ? undefined : slash).includes('@')) return undefined;
  return value;
}

/**
 * `NO_PROXY` is a host list. A comma-separated entry keeps its surrounding ASCII spaces removed, which is what the native
 * proxy parser reads. A raw control character, `@`, `?`, `#`, or internal whitespace means the value is some other URL.
 */
function noProxyHosts(value: string): string | undefined {
  if (value === '' || /[\r\n\t\v\f\p{Cc}@?#]/u.test(value)) return undefined;
  const entries = value.split(',').map(part => part.replace(/^ +| +$/gu, '')).filter(part => part.length > 0);
  if (entries.length === 0 || entries.some(entry => /\s/u.test(entry))) return undefined;
  return entries.join(',');
}

export function agyProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    HOME: env.HOME ?? homedir(), USERPROFILE: env.USERPROFILE, LOCALAPPDATA: env.LOCALAPPDATA, PATH: env.PATH ?? '',
    TMPDIR: env.TMPDIR, OAR_ANTIGRAVITY_BIN: env.OAR_ANTIGRAVITY_BIN, OAR_CHILD_STDERR: 'ignore', NO_COLOR: '1', TERM: 'dumb',
    // An inherited `false` re-enables agy's detached background updater, which then races the probe.
    [AGY_DISABLE_AUTO_UPDATE_ENV]: 'true',
    ...routingEnv(env),
  };
}

/**
 * Proxy, TLS CA, XDG and D-Bus values that the native CLI needs from the operator's session.
 * Vendor keys, `AGY_LLM_GATEWAY_*` overrides, and credentialed proxy URLs are never admitted (#3970).
 */
function routingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const forwarded: NodeJS.ProcessEnv = {};
  const admit = (names: readonly string[], accept: (value: string) => string | undefined): void => {
    for (const name of names) {
      const value = env[name];
      const admitted = value === undefined ? undefined : accept(value);
      if (admitted !== undefined) forwarded[name] = admitted;
    }
  };
  admit(PROXY_ENV, value => credentialFreeUrl(value, PROXY_PROTOCOLS));
  admit(NO_PROXY_ENV, noProxyHosts);
  admit(LOCATION_ENV, value => (value === '' || /\p{Cc}/u.test(value) ? undefined : value));
  return forwarded;
}

/**
 * Shared Antigravity probe-env overlay: pins auto-update off and explicitly nulls
 * vendor API keys plus every `AGY_LLM_GATEWAY_*` variable present in `process.env` or `env` (#3970).
 */
export function agyProbeEnvOverlay(
  env: Readonly<Record<string, string | null | undefined>> = process.env,
): Record<string, string | null> {
  const gatewayNulls = Object.fromEntries(
    [...new Set([
      ...AGY_GATEWAY_ENV_VARS,
      ...Object.keys(process.env).filter(key => key.startsWith(AGY_GATEWAY_ENV_PREFIX)),
      ...Object.keys(env).filter(key => key.startsWith(AGY_GATEWAY_ENV_PREFIX)),
    ])].map(key => [key, null] as const),
  );
  return {
    [AGY_DISABLE_AUTO_UPDATE_ENV]: 'true',
    GEMINI_API_KEY: null,
    GOOGLE_API_KEY: null,
    ...gatewayNulls,
  };
}

/**
 * OAR merges this overlay into the inherited session and drops every `null`. The explicit nulls keep
 * vendor keys and every `AGY_LLM_GATEWAY_*` override out even when the caller passes one that `process.env` does not hold.
 */
export function agyEnvironment(env: NodeJS.ProcessEnv): Record<string, string | null> {
  return {
    ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    ...Object.fromEntries(Object.entries(agyProbeEnv(env)).map(([key, value]) => [key, value ?? null])),
    ...agyProbeEnvOverlay(env),
  };
}

const HOST_CLI_VERSION_TIMEOUT_MS = 5_000;

export type HostCliVersionProbeResult =
  | { readonly status: 'missing' }
  | { readonly status: 'launch_error'; readonly path: string; readonly error: string }
  | { readonly status: 'failed'; readonly path: string; readonly error: string }
  | { readonly status: 'ok'; readonly path: string; readonly stdout: string };

const CODEX_PROBE_PASSTHROUGH_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PATH',
  'PATHEXT',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR',
]);

function codexProbeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const canonical = platform === 'win32' ? key.toUpperCase() : key;
    if (CODEX_PROBE_PASSTHROUGH_KEYS.has(canonical)) child[key] = value;
  }
  if (child.HOME === undefined) child.HOME = homedir();
  if (child.PATH === undefined && child.Path === undefined) child.PATH = '';
  child.NO_COLOR = '1';
  child.TERM = 'dumb';
  return child;
}

function probeHostCliVersion(
  command: 'agy' | 'codex',
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  childEnv: NodeJS.ProcessEnv,
): HostCliVersionProbeResult {
  const target = resolveWindowsPathCommand(command, { env, platform });
  if (target === null) return { status: 'missing' };
  if (target.launchError !== null) return { status: 'launch_error', path: target.path, error: target.launchError };
  const result = spawnSync(target.command, [...target.args, '--version'], {
    encoding: 'utf8',
    timeout: HOST_CLI_VERSION_TIMEOUT_MS,
    env: childEnv,
    windowsHide: true,
  });
  if (result.status !== 0 || result.error) {
    const error = result.stderr || result.stdout || String(result.error?.message ?? result.error ?? `${command} --version failed`);
    return { status: 'failed', path: target.path, error: error.trim() };
  }
  return { status: 'ok', path: target.path, stdout: result.stdout.trim() };
}

/** Probe `agy --version` through Windows shim resolution and the sanitized `agyProbeEnv`. */
export function probeAgyVersion(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): HostCliVersionProbeResult {
  return probeHostCliVersion('agy', env, platform, agyProbeEnv(env));
}

/** Probe `codex --version` through Windows shim resolution and a minimal non-secret probe env. */
export function probeCodexVersion(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): HostCliVersionProbeResult {
  return probeHostCliVersion('codex', env, platform, codexProbeEnv(env, platform));
}

export function isAgyCatalogModel(row: unknown): row is AgyCatalogModel {
  return isRecord(row) && seatModelShapeValid('agy', row.id)
    && (row.efforts === null || (Array.isArray(row.efforts) && row.efforts.every(effort => seatModelShapeValid('agy', effort))));
}

/** The launch probe in a worker thread, so a slow catalog does not stop the operator's other routes. */
export function readAgyCatalogOffThread(env: NodeJS.ProcessEnv): Promise<AgyProbe> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./seats-dispatch/agy-catalog-thread.ts', import.meta.url), { workerData: { env: { ...env } } });
    worker.once('message', resolve);
    worker.once('error', () => resolve({ kind: 'unknown' }));
    worker.once('exit', () => resolve({ kind: 'unknown' }));
  });
}

/** Run the seat-pool host probe in a worker thread so Operator routes never block the event loop (#4031). */
export function collectSeatPoolSnapshotOffThread(env: NodeJS.ProcessEnv, includeAgy: boolean): Promise<SeatPoolSnapshot> {
  const fallback: SeatPoolSnapshot = {
    probes: [
      ...CATALOG_RUNTIMES.map(id => emptySeatPoolProbe(id, 'unknown')),
      ...(includeAgy ? [emptySeatPoolProbe('agy', 'unknown')] : []),
      emptySeatPoolProbe('pi', 'unknown'),
    ],
    ...(includeAgy ? { agy_probe: { kind: 'unknown' } } : {}),
  };
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./seats-dispatch/seat-pool-thread.ts', import.meta.url), {
      workerData: { env: { ...env }, includeAgy },
    });
    worker.once('message', resolve);
    worker.once('error', () => resolve(fallback));
    worker.once('exit', () => resolve(fallback));
  });
}

export function projectAgyCatalog(catalog: Extract<Awaited<ReturnType<typeof antigravityRuntime.listModels>>, { readonly kind: 'ok' }>): Map<string, AgyCatalogModel> {
  const models = new Map<string, AgyCatalogModel>();
  for (const { id, disabled, effortLevels = [], effortUnavailableReason } of catalog.models) {
    if (disabled === undefined && seatModelShapeValid('agy', id)) {
      // A null menu: agy lists the model but could not report its efforts.
      models.set(id, { id, efforts: effortUnavailableReason === undefined ? effortLevels.filter(effort => seatModelShapeValid('agy', effort)) : null });
    }
  }
  // OAR's ACP catalog exposes base IDs plus effort menus. The interactive CLI also takes suffixed IDs.
  const nativeIds = new Set(catalog.models.map(model => model.id));
  for (const { id, efforts } of [...models.values()]) {
    for (const effort of efforts ?? []) {
      const variant = `${id}-${effort}`;
      if (!nativeIds.has(variant) && seatModelShapeValid('agy', variant)) models.set(variant, { id: variant, efforts: [effort] });
    }
  }
  return models;
}

export async function probeSeatCatalog(id: typeof CATALOG_RUNTIMES[number], command: string): Promise<SeatPoolProbe> {
  if (command === '') return emptySeatPoolProbe(id, 'not_installed');
  let probe = emptySeatPoolProbe(id, 'unknown');
  try {
    const runtime = id === 'claude' ? (await import('@botiverse/oar/runtimes/claude')).claudeRuntime
      : (await import('@botiverse/oar/runtimes/codex')).codexRuntime;
    const { installation, authStatus, listModels } = runtime;
    if (installation === undefined || authStatus === undefined || listModels === undefined) return probe;
    const env = { [id === 'claude' ? 'OAR_CLAUDE_BIN' : 'OAR_CODEX_BIN']: command };
    const installed = await installation({ env });
    if (installed.kind === 'not_found') return emptySeatPoolProbe(id, 'not_installed');
    if (installed.kind !== 'available') return probe;
    probe = { ...probe, installation: 'available', sign_in: 'unknown' };
    const { kind: signIn } = await authStatus(installed, { timeoutMs: SEAT_POOL_MEMBER_MS });
    if (signIn !== 'logged_in') return { ...probe, sign_in: signIn };
    probe = { ...probe, sign_in: 'logged_in', models: 'unknown' };
    const catalog = await listModels(installed, { cwd: process.cwd(), timeoutMs: SEAT_POOL_MEMBER_MS });
    if (catalog.kind === 'unauthenticated') return { ...probe, models: 'unauthenticated' };
    if (catalog.kind !== 'ok') return probe;
    const wanted = catalogProbeModelIds(id);
    return { ...probe, models: 'ok', listed: catalog.models.filter(model => wanted.has(model.id))
      .map(model => ({ id: model.id, disabled: model.disabled !== undefined })) };
  } catch {
    return probe;
  }
}
