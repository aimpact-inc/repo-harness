import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { readbackDiagram, readbackExitCode, type RenderPassOptions, type RenderPassResult } from '../../effects/operator/diagram-readback';
import { fileURLToPath } from 'node:url';
import { hostConfigurationRoot } from '../installer/configuration-ownership';
import { SETUP_HOSTS } from '../../core/setup/types';
import { globalRuntimeContextHosts, inspectGlobalContext, preflightGlobalContextRefresh, setReportingLanguage, type GlobalContextHost } from '../installer/global-context';
import { readRecordedInstallState } from '../../effects/host-config/install-state';
import { recordedAntigravityRules } from '../installer/targets/antigravity';
import { antigravityGlobalRulesPath, resolveUserConfigFile } from '../../effects/host-config/gate';
import { OperatorWriteRefusal } from '../../effects/operator/write-run';
import { acquireRuntimeTransactionLock, globalRuntimeScope } from '../../effects/locking/runtime-transaction-lock';
import { ExclusiveLockContentionError } from '../../effects/locking/exclusive-directory-lock';
import { OPERATOR_SERVER_PROTOCOL, OperatorServerError, startOperatorServer, type OperatorLanguageSettingsAdapter, type OperatorServerOptions } from '../../effects/operator/server';
import { OPERATOR_DEFAULT_HOST, OPERATOR_DEFAULT_MAX_CONCURRENCY, OPERATOR_DEFAULT_PORT, OPERATOR_DEFAULT_TIMEOUT_MS } from '../../core/review/operator-console-port';

export interface OperatorServeRawOptions {
  readonly host?: string;
  readonly port?: string;
  readonly maxConcurrency?: string;
  readonly timeoutMs?: string;
  readonly runtimeStatusConfig?: string;
  readonly exitOnStdinClose?: boolean;
}

export interface OperatorServeOptions extends OperatorServerOptions {
  readonly host: string;
  readonly port: number;
  readonly max_concurrency: number;
  readonly timeout_ms: number;
  /** Opt-in: shut down when stdin reaches EOF, so a killed parent cannot leave the server listening. */
  readonly exit_on_stdin_close: boolean;
}

export class OperatorArgumentError extends Error {
  readonly code = 'invalid_argument' as const;

  constructor(message: string) {
    super(message);
    this.name = 'OperatorArgumentError';
  }
}

function integerOption(
  value: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) {
    throw new OperatorArgumentError(`--${name} is required`);
  }
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new OperatorArgumentError(`--${name} must be an integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new OperatorArgumentError(`--${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

export function parseOperatorServeOptions(raw: OperatorServeRawOptions): OperatorServeOptions {
  const host = raw.host?.trim() || OPERATOR_DEFAULT_HOST;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new OperatorArgumentError('--host must be 127.0.0.1 or ::1');
  }
  const port = raw.port === undefined ? OPERATOR_DEFAULT_PORT : integerOption(raw.port, 'port', 0, 65_535);
  const maxConcurrency = raw.maxConcurrency === undefined
    ? OPERATOR_DEFAULT_MAX_CONCURRENCY
    : integerOption(raw.maxConcurrency, 'max-concurrency', 1, 16);
  const timeoutMs = raw.timeoutMs === undefined
    ? OPERATOR_DEFAULT_TIMEOUT_MS
    : integerOption(raw.timeoutMs, 'timeout-ms', 1_000, 30_000);
  if (raw.runtimeStatusConfig !== undefined && !isAbsolute(raw.runtimeStatusConfig)) throw new OperatorArgumentError('--runtime-status-config must be an absolute path');
  return {
    ...(raw.runtimeStatusConfig ? { runtime_status_config: raw.runtimeStatusConfig } : {}),
    host,
    port,
    max_concurrency: maxConcurrency,
    timeout_ms: timeoutMs,
    exit_on_stdin_close: raw.exitOnStdinClose === true,
  };
}

function outputOperatorError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const invalid = error instanceof OperatorArgumentError
    || (error instanceof OperatorServerError && error.code === 'invalid_argument');
  process.stderr.write(`${JSON.stringify({ ok: false, error: invalid ? 'invalid_argument' : 'operator_server_unavailable', message })}\n`);
  process.exitCode = invalid ? 2 : 1;
}

export function createOperatorLanguageSettings(
  env: NodeJS.ProcessEnv = process.env,
  sourceRoot = fileURLToPath(new URL('../../../', import.meta.url)),
): OperatorLanguageSettingsAdapter {
  const home = hostConfigurationRoot(env);
  const reportingHosts = (): GlobalContextHost[] => {
    const piSelected = readRecordedInstallState(env)?.plugins.some(({ id }) => id === 'pi') === true;
    const hosts: GlobalContextHost[] = [...globalRuntimeContextHosts('both', piSelected)];
    if (recordedAntigravityRules(env, true) && existsSync(resolveUserConfigFile(env, antigravityGlobalRulesPath(env)))) {
      hosts.push('antigravity');
    }
    return hosts;
  };
  return {
    readReportingLanguage() {
      const hosts = reportingHosts();
      const plan = preflightGlobalContextRefresh(sourceRoot, home, hosts, undefined);
      return { hosts: SETUP_HOSTS.map((host) => {
        const file = plan.files[hosts.indexOf(host)];
        if (file === undefined) return { host, state: 'not-set-up', preset: null };
        return { host, state: file.state, preset: file.state === 'unreadable' || file.current === null
          ? null : inspectGlobalContext(file.current, sourceRoot).language?.preset ?? null };
      }) };
    },
    setReportingLanguage(host, preset) {
      if (!reportingHosts().includes(host)) return null;
      return withOperatorRuntimeLock(env, 'Wait for rh update or install to finish, then save again.',
        () => setReportingLanguage(home, sourceRoot, [host], preset));
    },
  };
}

function withOperatorRuntimeLock<T>(env: NodeJS.ProcessEnv, nextAction: string, action: () => T): T {
  let lock;
  try { lock = acquireRuntimeTransactionLock(globalRuntimeScope(env), { waitTimeoutMs: 1 }); }
  catch (error) {
    if (!(error instanceof ExclusiveLockContentionError)) throw error;
    throw new OperatorWriteRefusal(409, 'runtime_busy', 'An install or update holds the runtime transaction lock.', nextAction);
  }
  try { return action(); }
  finally { lock.release(); }
}

/**
 * Start the local server and keep the CLI alive until an interrupt signal, or
 * until stdin reaches EOF when `exit_on_stdin_close` is set: a parent that is
 * killed leaves the child one last signal to read, its own closed pipe.
 * `serve` owns the background Dev Activity, setup, notify, Bot access, docs
 * and tests collectors; the server stops them on close.
 */
export async function runOperatorServe(options: OperatorServeOptions): Promise<void> {
  const server = await startOperatorServer({
    ...options,
    language_settings: createOperatorLanguageSettings(options.env),
    runtime_collector: true,
    dev_activity_collector: true,
    setup_collector: true,
    bot_access_collector: true,
    docs_collector: true,
    tests_collector: true,
    execution_collector: true,
    architecture_map_collector: true,
  });
  process.stdout.write(`${JSON.stringify({ url: server.url, write_token: server.write_token, protocol: OPERATOR_SERVER_PROTOCOL })}\n`);
  const stdin = process.stdin;
  let shutdown: (() => void) | undefined;
  const onStdinClose = () => shutdown?.();
  try {
    await new Promise<void>((resolve, reject) => {
      let shuttingDown = false;
      shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        void server.close().then(resolve, reject);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (options.exit_on_stdin_close) {
        // `end` is EOF; `close` is also an ended or destroyed pipe. Without the flag stdin stays unread.
        stdin.once('end', onStdinClose);
        stdin.once('close', onStdinClose);
        stdin.resume();
      }
    });
  } finally {
    if (shutdown !== undefined) {
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
    }
    if (options.exit_on_stdin_close) {
      stdin.removeListener('end', onStdinClose);
      stdin.removeListener('close', onStdinClose);
      stdin.pause();
    }
  }
}

export async function serve(raw: OperatorServeRawOptions): Promise<void> {
  try {
    await runOperatorServe(parseOperatorServeOptions(raw));
  } catch (error) {
    outputOperatorError(error);
  }
}

type RenderPassFn = (options: RenderPassOptions) => Promise<RenderPassResult>;

const READBACK_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Prints one JSON result: the PNG path, or the errors that name the element. The render
 * child is detached, so a termination signal aborts the render and the command waits for
 * its cleanup (browser group, scratch directory) before it returns.
 */
export async function diagram(file: string, deps: { readonly env?: NodeJS.ProcessEnv; readonly render?: RenderPassFn } = {}): Promise<void> {
  let text: string;
  try { text = readFileSync(file === '-' ? 0 : file, 'utf8'); }
  catch { process.stderr.write(`${JSON.stringify({ ok: false, error: 'input_unreadable' })}\n`); process.exitCode = 2; return; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const name of READBACK_SIGNALS) process.on(name, abort);
  try {
    const result = await readbackDiagram(text, { label: file === '-' ? 'stdin' : file, env: deps.env ?? process.env, signal: controller.signal, render: deps.render });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = readbackExitCode(result);
  } finally {
    for (const name of READBACK_SIGNALS) process.off(name, abort);
  }
}
