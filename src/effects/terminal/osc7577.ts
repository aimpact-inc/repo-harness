import { encodeOsc7577Clear, encodeOsc7577Register } from '../../core/terminal/osc7577';

export const HC_TERMINAL_ID_ENV = 'HC_TERMINAL_ID';
export const OSC7577_TOKEN_ENV = 'OSC7577_TOKEN';

export interface Osc7577Stdout {
  readonly isTTY?: boolean;
  write(chunk: string): unknown;
}

export interface RegisterOsc7577ResumeInput {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Osc7577Stdout;
  readonly pid?: number;
  readonly nowSec?: number;
}

export interface ClearOsc7577ResumeInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Osc7577Stdout;
  readonly pid?: number;
  readonly nowSec?: number;
}

function osc7577Context(
  env: NodeJS.ProcessEnv = process.env,
  stdout: Osc7577Stdout = process.stdout,
): { readonly token: string; readonly stdout: Osc7577Stdout } | null {
  const terminalId = env[HC_TERMINAL_ID_ENV];
  const token = env[OSC7577_TOKEN_ENV];
  if (typeof terminalId !== 'string' || terminalId.length === 0) return null;
  if (typeof token !== 'string' || token.length === 0) return null;
  if (stdout.isTTY !== true) return null;
  return { token, stdout };
}

function currentUnixSec(nowSec?: number): number {
  return nowSec ?? Math.floor(Date.now() / 1000);
}

function writeOsc7577(stdout: Osc7577Stdout, sequence: string): boolean {
  try {
    stdout.write(sequence);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reconstruct the launch argv for the current process, preserving runtime flags in `process.execArgv`
 * (such as `--no-env-file --config=/dev/null` used by resident board workers).
 */
export function currentProcessOsc7577Argv(
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): readonly string[] {
  if (argv.length === 0) return [];
  if (execArgv.length === 0) return [...argv];
  return [argv[0]!, ...execArgv, ...argv.slice(1)];
}

/**
 * Emit a signed OSC 7577 registration sequence when running inside a TTY `hc` terminal with `OSC7577_TOKEN`.
 * Returns whether the escape sequence was emitted.
 */
export function registerOsc7577Resume(input: RegisterOsc7577ResumeInput): boolean {
  const context = osc7577Context(input.env, input.stdout);
  if (context === null) return false;
  const sequence = encodeOsc7577Register({
    pid: input.pid ?? process.pid,
    time: currentUnixSec(input.nowSec),
    argv: input.argv,
    token: context.token,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
  });
  return writeOsc7577(context.stdout, sequence);
}

/**
 * Emit a signed OSC 7577 `clear=1` sequence on clean shutdown when running inside a TTY `hc` terminal.
 * Returns whether the escape sequence was emitted.
 */
export function clearOsc7577Resume(input: ClearOsc7577ResumeInput = {}): boolean {
  const context = osc7577Context(input.env, input.stdout);
  if (context === null) return false;
  const sequence = encodeOsc7577Clear({
    pid: input.pid ?? process.pid,
    time: currentUnixSec(input.nowSec),
    token: context.token,
  });
  return writeOsc7577(context.stdout, sequence);
}

/** Return a shallow copy of `env` with `OSC7577_TOKEN` removed so child processes do not inherit it. */
export function withoutOsc7577Token(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const copy = { ...env };
  const windows = platform === 'win32';
  for (const key of Object.keys(copy)) {
    if ((windows ? key.toUpperCase() : key) === OSC7577_TOKEN_ENV) {
      delete copy[key];
    }
  }
  return copy;
}

export interface Osc7577WatchLifecycleOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Osc7577Stdout;
  readonly pid?: number;
  readonly nowSec?: () => number;
  /** Scrub `OSC7577_TOKEN` from `env` after capturing it for shutdown clear; defaults to `true` when `env === process.env`. */
  readonly scrubTokenFromEnv?: boolean;
}

/**
 * Wrap a resident watch loop with OSC 7577 startup registration and clean-shutdown clear.
 * Emits `clear=1` only on `SIGINT` or normal/error non-signal return — never on `SIGHUP` or `SIGTERM`,
 * so `hc server stop` and holder-loss recovery keep the terminal's resume command intact.
 */
export async function withOsc7577WatchLifecycle(
  options: Osc7577WatchLifecycleOptions,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const pid = options.pid ?? process.pid;
  const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const registered = registerOsc7577Resume({
    argv: options.argv ?? currentProcessOsc7577Argv(),
    cwd: options.cwd,
    env,
    stdout,
    pid,
    nowSec: nowSec(),
  });
  const clearEnv = registered ? { ...env } : env;
  if (registered && (options.scrubTokenFromEnv ?? (env === process.env))) {
    const windows = process.platform === 'win32';
    for (const key of Object.keys(env)) {
      if ((windows ? key.toUpperCase() : key) === OSC7577_TOKEN_ENV) {
        delete env[key];
      }
    }
  }
  const controller = new AbortController();
  const onSigint = () => {
    controller.abort();
  };
  process.once('SIGINT', onSigint);
  try {
    await run(controller.signal);
  } finally {
    process.off('SIGINT', onSigint);
    if (registered) {
      clearOsc7577Resume({ env: clearEnv, stdout, pid, nowSec: nowSec() });
    }
  }
}
