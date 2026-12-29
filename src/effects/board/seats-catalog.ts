import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { AGY_DISABLE_AUTO_UPDATE_ENV, AGY_GATEWAY_ENV_PREFIX, AGY_GATEWAY_ENV_VARS } from '../../core/board/seats-dispatch/seat-launch-runtimes';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../../core/board/seats-dispatch/seat-pool';
import { seatModelShapeValid, type AgyCatalogModel } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { resolveWindowsPathCommand } from '../process-windows-launcher.mjs';
import { catalogRpc, runHostProbe, SEAT_POOL_MEMBER_MS, withCatalogChannel, type AgyProbe } from './host-catalog-reader';

export type { AgyProbe } from './host-catalog-reader';

// Codex installation runs both a readiness and a version check before its catalog query.
export const SEAT_POOL_CHILD_MS = 120_000;
export const AGY_CATALOG_CHILD_MS = 60_000;
export const AGY_CATALOG_CHILD_ARG = '--agy-catalog';
export const CATALOG_RUNTIMES = ['claude', 'codex'] as const;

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
    TMPDIR: env.TMPDIR, OAR_ANTIGRAVITY_BIN: env.OAR_ANTIGRAVITY_BIN, NO_COLOR: '1', TERM: 'dumb',
    ...(process.platform === 'win32' ? {
      PATH: env.PATH ?? env.Path ?? '', PATHEXT: env.PATHEXT, APPDATA: env.APPDATA,
      SYSTEMROOT: env.SYSTEMROOT ?? env.SystemRoot, WINDIR: env.WINDIR, TEMP: env.TEMP, TMP: env.TMP,
    } : {}),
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

/** Complete environment for native agy spawns, including from the shared seat-pool child. */
export function agyEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(agyProbeEnv(env)).filter(([, value]) => value !== undefined));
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

export interface CodexReadonlyExecInput {
  readonly model: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

const CODEX_EXEC_STRIPPED_ENV = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AGY_LLM_GATEWAY_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
] as const;

/** Run `codex exec -s read-only` through the owning launcher with secret tokens stripped. */
export function runCodexReadonlyExec(input: CodexReadonlyExecInput): Promise<string> {
  if (input.signal?.aborted) {
    return Promise.reject(new DOMException('observer aborted', 'AbortError'));
  }
  const baseEnv = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const target = resolveWindowsPathCommand('codex', { env: baseEnv, platform });
  if (target === null) return Promise.reject(new Error('codex binary not found'));
  if (target.launchError !== null) return Promise.reject(new Error(target.launchError));
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  for (const name of CODEX_EXEC_STRIPPED_ENV) delete childEnv[name];
  if (childEnv.HOME === undefined) childEnv.HOME = homedir();
  const args = [
    ...target.args,
    'exec',
    '-m',
    input.model,
    '-c',
    'model_reasoning_effort="medium"',
    '-s',
    'read-only',
    '--skip-git-repo-check',
    '-',
  ];
  return new Promise((resolveOutput, reject) => {
    const child = spawn(target.command, args, {
      cwd: input.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = () => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      input.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolveOutput(stdout);
    };
    const terminate = (reason: Error) => {
      if (!exited && killTimer === undefined) {
        child.kill('SIGTERM');
        // Keep the SIGKILL timer active until child close/error so hung observers cannot survive timeout.
        killTimer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL');
        }, 2_000);
      }
      settle(reason);
    };
    const onAbort = () => terminate(new DOMException('observer aborted', 'AbortError'));
    const timeoutTimer = setTimeout(() => terminate(new Error('codex read-only exec timed out')), input.timeoutMs);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', error => {
      exited = true;
      clearKillTimer();
      settle(error);
    });
    child.once('close', code => {
      exited = true;
      clearKillTimer();
      if (code !== 0) {
        settle(new Error(stderr.trim() || `codex exec exited with ${String(code)}`));
        return;
      }
      settle();
    });
    child.stdin?.end(input.prompt, 'utf8');
  });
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

function claudeCatalogEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_CHROME_MCP_ORG_DENIED', 'CLAUDE_CODE_EVAL_INTERVIEW_SESSION', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
    'CLAUDE_CODE_HOST_WORKTREE', 'CLAUDE_CODE_HOST_WORKTREE_FENCE', 'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) delete env[key];
  return env;
}

type NativeSeatCatalog = Pick<SeatPoolProbe, 'models' | 'listed'>;

function decodeListedModels(
  rows: unknown,
  runtime: typeof CATALOG_RUNTIMES[number],
  field: 'value' | 'model',
): SeatPoolProbe['listed'] {
  if (!Array.isArray(rows)) throw new Error('Host catalog did not return a model list');
  return rows.flatMap(row => {
    if (!isRecord(row) || typeof row[field] !== 'string' || row[field].trim() === '') throw new Error('Invalid host model entry');
    const id = row[field].trim();
    // `default` names no model: the Claude CLI replaces it with one of the others.
    if (id === 'default' || !seatModelShapeValid(runtime, id) || (runtime === 'codex' && row.hidden === true)) return [];
    return [{ id, disabled: runtime === 'claude' && row.disabled === true }];
  });
}

async function readClaudeCatalog(command: string, env: NodeJS.ProcessEnv): Promise<NativeSeatCatalog | undefined> {
  const requestId = randomUUID();
  const { value } = await withCatalogChannel<NativeSeatCatalog>(command, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  ], { env }, Date.now() + SEAT_POOL_MEMBER_MS, async channel => {
    // The control channel answers before a turn. Hooks and configured MCP servers stay disabled.
    const message = await channel.request({
      type: 'control_request', request_id: requestId, request: { subtype: 'list_models' },
    }, row => row.type === 'control_response' && isRecord(row.response) && row.response.request_id === requestId);
    const response = message.response;
    if (!isRecord(response)) return { models: 'unknown', listed: [] };
    if (response.subtype === 'success' && isRecord(response.response)) {
      return { models: 'ok', listed: decodeListedModels(response.response.models, 'claude', 'value') };
    }
    const detail = response.error ?? response.message;
    return { models: typeof detail === 'string' && /log(?:ged)? ?in|auth|api key/iu.test(detail) ? 'unauthenticated' : 'unknown', listed: [] };
  });
  return value;
}

async function readCodexCatalog(command: string, env: NodeJS.ProcessEnv): Promise<NativeSeatCatalog | undefined> {
  const { value } = await withCatalogChannel<NativeSeatCatalog>(command, ['app-server', '--listen', 'stdio://'],
    { env }, Date.now() + SEAT_POOL_MEMBER_MS, async channel => {
      const rpc = catalogRpc(channel, false);
      await rpc.request('initialize', { clientInfo: { name: 'repo-harness', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      rpc.notify('initialized', {});
      const listed: SeatPoolProbe['listed'][number][] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await rpc.request('model/list', cursor === null ? {} : { cursor });
        listed.push(...decodeListedModels(page.data, 'codex', 'model'));
        const next = page.nextCursor;
        if (next !== null && next !== undefined && (typeof next !== 'string' || next === '' || seen.has(next))) {
          throw new Error('Invalid Codex catalog cursor');
        }
        cursor = next ?? null;
        if (cursor !== null) seen.add(cursor);
      } while (cursor !== null);
      return { models: 'ok', listed };
    });
  return value;
}

async function readSeatSignIn(id: typeof CATALOG_RUNTIMES[number], command: string, env: NodeJS.ProcessEnv): Promise<SeatPoolProbe['sign_in']> {
  const auth = await runHostProbe(command, id === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'], { env }, SEAT_POOL_MEMBER_MS);
  if (id === 'claude') {
    if (auth.status !== 0 && auth.status !== 1) return 'unknown';
    const status: unknown = JSON.parse(auth.stdout);
    if (!isRecord(status)) return 'unknown';
    return status.loggedIn === true && auth.status === 0 ? 'logged_in'
      : status.loggedIn === false && auth.status === 1 ? 'logged_out' : 'unknown';
  }
  if (auth.status === 0) return 'logged_in';
  return auth.status === 1 && /^Not logged in\b/mu.test(`${auth.stdout}\n${auth.stderr}`) ? 'logged_out' : 'unknown';
}

export async function probeSeatCatalog(id: typeof CATALOG_RUNTIMES[number], command: string): Promise<SeatPoolProbe> {
  if (command === '') return emptySeatPoolProbe(id, 'not_installed');
  let probe = emptySeatPoolProbe(id, 'unknown');
  const env = id === 'claude' ? claudeCatalogEnv() : process.env;
  try {
    if (id === 'codex') {
      const help = await runHostProbe(command, ['app-server', '--help'], { env }, SEAT_POOL_MEMBER_MS);
      if (help.status !== 0 || !/\bUsage:\s+codex(?:\.exe)?\s+app-server\b/iu.test(`${help.stdout}\n${help.stderr}`)) return probe;
    }
    const version = await runHostProbe(command, ['--version'], { env }, SEAT_POOL_MEMBER_MS);
    const identity = id === 'claude' ? /\(Claude Code\)/iu : /^codex(?:-cli)?\s+\d+\.\d+\.\d+/iu;
    if (version.status !== 0 || !identity.test(version.stdout.trim())) return probe;
    probe = { ...probe, installation: 'available', sign_in: 'unknown' };
    const signIn = await readSeatSignIn(id, command, env);
    if (signIn !== 'logged_in') return { ...probe, sign_in: signIn };
    probe = { ...probe, sign_in: 'logged_in', models: 'unknown' };
    const catalog = await (id === 'claude' ? readClaudeCatalog : readCodexCatalog)(command, env);
    return catalog === undefined ? probe : { ...probe, ...catalog };
  } catch {
    return probe;
  }
}
