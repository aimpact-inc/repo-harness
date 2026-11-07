import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { checkHealth, loginShellCommand, parseLoginShellOutput, parseServeUrl, SUPPORTED_PROTOCOL } from './startup-contract.js';

export const LOGIN_SHELL_TIMEOUT_MS = 10_000;
export const SERVE_URL_TIMEOUT_MS = 30_000;
export const HEALTH_TIMEOUT_MS = 5_000;
const OUTPUT_TAIL_CHARS = 2_000;
const URL_LINE_MAX_CHARS = 4_096;

export type FailureCode =
  | 'login_shell_unset' | 'login_shell_failed' | 'login_shell_timeout' | 'login_shell_marker_missing' | 'login_shell_output_invalid'
  | 'cli_not_found' | 'serve_start_failed' | 'serve_start_timeout' | 'serve_url_invalid' | 'serve_exited' | 'serve_load_failed'
  | 'health_unreachable' | 'health_invalid' | 'protocol_unsupported';

export interface StartupFailure {
  readonly code: FailureCode;
  readonly next_action: string;
  readonly detail?: string;
}

type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: StartupFailure };
const fail = (code: FailureCode, next_action: string, detail?: string): { ok: false; failure: StartupFailure } =>
  ({ ok: false, failure: detail === undefined ? { code, next_action } : { code, next_action, detail } });

const SHELL_REPAIR = 'Check that "$SHELL -ilc true" finishes quickly in Terminal, then reopen the app.';
const SERVE_REPAIR = 'Run "repo-harness operator serve --port 0" in Terminal to see why it does not start.';
const UPDATE_REPAIR = 'Run "repo-harness update", then reopen the app.';

/**
 * Read the login shell environment once. A Finder or Dock launch has only the
 * system PATH, and the CLI and its tools are often on PATH only through the
 * user's rc files, so the shell must be interactive and login (`-ilc`).
 */
export function readLoginShellEnvironment(): Promise<Result<Readonly<Record<string, string>>>> {
  const shell = process.env.SHELL;
  if (shell === undefined || shell === '') return Promise.resolve(fail('login_shell_unset', 'Set a login shell for this user account, then reopen the app.'));
  const marker = `repo-harness-desktop-env-${randomUUID()}`;
  return new Promise(resolve => {
    let stdout = '';
    let settled = false;
    const child = spawn(shell, ['-ilc', loginShellCommand(marker)], { stdio: ['ignore', 'pipe', 'ignore'] });
    const settle = (result: Result<Readonly<Record<string, string>>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(fail('login_shell_timeout', SHELL_REPAIR, `${shell} -ilc did not finish within ${LOGIN_SHELL_TIMEOUT_MS} ms`));
    }, LOGIN_SHELL_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      // Resolve on the closing marker: a process started by an rc file may keep stdout open after the shell exits.
      const parsed = parseLoginShellOutput(stdout, marker);
      if (parsed === null) return;
      settle(parsed.ok ? { ok: true, value: parsed.env } : fail(parsed.code, SHELL_REPAIR));
    });
    child.on('error', error => settle(fail('login_shell_failed', SHELL_REPAIR, `${shell}: ${error.message}`)));
    child.on('close', (code, signal) => settle(fail('login_shell_marker_missing', SHELL_REPAIR, `${shell} -ilc exited with ${signal ?? code} before printing its environment`)));
  });
}

export interface OperatorServer {
  readonly origin: string;
  readonly version: string;
}

/** One `operator serve` child. `stop` sends SIGTERM; the server closes itself on that signal. */
export class ServerProcess {
  private readonly child: ChildProcess;
  private stderrTail = '';
  private exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null = null;
  private stopped = false;

  constructor(env: Readonly<Record<string, string>>) {
    this.child = spawn('repo-harness', ['operator', 'serve', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-OUTPUT_TAIL_CHARS); });
    this.child.once('exit', (code, signal) => { this.exit = { code, signal }; });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.exit === null) this.child.kill('SIGTERM');
  }

  private get exitFailure(): StartupFailure | null {
    return this.exit === null ? null : {
      code: 'serve_exited',
      next_action: 'Reopen the app to start a new server.',
      detail: this.exitDetail(this.exit.code, this.exit.signal),
    };
  }

  /** Called once if the server exits by itself after startup. */
  onExit(listener: (failure: StartupFailure) => void): void {
    const report = () => {
      const failure = this.exitFailure;
      if (!this.stopped && failure !== null) listener(failure);
    };
    if (this.exit !== null) report();
    else this.child.once('exit', report);
  }

  /** Read the first stdout line, then check `/healthz`. Any failure stops the child. */
  async start(): Promise<Result<OperatorServer>> {
    const url = await this.firstLine();
    const earlyExit = this.exitFailure;
    if (earlyExit !== null) return { ok: false, failure: earlyExit };
    if (!url.ok) { this.stop(); return url; }
    const origin = parseServeUrl(url.value);
    if (origin === null) {
      this.stop();
      return fail('serve_url_invalid', SERVE_REPAIR, url.value.slice(0, OUTPUT_TAIL_CHARS));
    }
    const controller = new AbortController();
    const abortOnExit = () => controller.abort();
    this.child.once('exit', abortOnExit);
    const health = await readHealth(origin, controller.signal);
    this.child.removeListener('exit', abortOnExit);
    const healthExit = this.exitFailure;
    if (healthExit !== null) return { ok: false, failure: healthExit };
    if (!health.ok) this.stop();
    return health;
  }

  private firstLine(): Promise<Result<string>> {
    return new Promise(resolve => {
      let stdout = '';
      let settled = false;
      const settle = (result: Result<string>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => settle(fail('serve_start_timeout', SERVE_REPAIR, `no URL line within ${SERVE_URL_TIMEOUT_MS} ms`)), SERVE_URL_TIMEOUT_MS);
      this.child.stdout!.setEncoding('utf8');
      // Keep draining after the first line so the server never blocks on a full pipe.
      this.child.stdout!.on('data', (chunk: string) => {
        if (settled) return;
        stdout += chunk;
        const newline = stdout.indexOf('\n');
        if (newline !== -1) settle({ ok: true, value: stdout.slice(0, newline) });
        else if (stdout.length > URL_LINE_MAX_CHARS) settle({ ok: true, value: stdout });
      });
      this.child.once('error', error => settle((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? fail('cli_not_found', 'Install repo-harness so that "repo-harness" runs in Terminal, then reopen the app.', 'repo-harness is not on the login shell PATH')
        : fail('serve_start_failed', SERVE_REPAIR, error.message)));
      this.child.once('exit', (code, signal) => settle(fail('serve_start_failed', SERVE_REPAIR,
        [this.exitDetail(code, signal), stdout.trim()].filter(Boolean).join('\n'))));
    });
  }

  private exitDetail(code: number | null, signal: NodeJS.Signals | null): string {
    return [`operator serve exited with ${signal ?? `code ${code}`}`, this.stderrTail.trim()].filter(Boolean).join('\n');
  }
}

async function readHealth(origin: string, signal: AbortSignal): Promise<Result<OperatorServer>> {
  let body: unknown;
  try {
    const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]) });
    if (response.status !== 200) return fail('health_unreachable', SERVE_REPAIR, `GET /healthz answered ${response.status}`);
    body = await response.json();
  } catch (error) {
    return fail('health_unreachable', SERVE_REPAIR, `GET /healthz failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const health = checkHealth(body);
  switch (health.kind) {
    case 'supported':
      return { ok: true, value: { origin, version: health.version } };
    case 'invalid':
      return fail('health_invalid', UPDATE_REPAIR, 'GET /healthz did not return the repo-harness operator health');
    case 'server_older':
    case 'server_newer':
      return fail('protocol_unsupported',
        health.kind === 'server_older' ? UPDATE_REPAIR : 'Update Repo Harness desktop, then reopen it.',
        `expected protocol ${SUPPORTED_PROTOCOL}, server protocol ${health.protocol}, server version ${health.version ?? 'not reported'}`);
  }
}
