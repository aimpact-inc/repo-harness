import { execFile, spawn, spawnSync, type ExecFileException, type SpawnSyncReturns } from 'child_process';
import { createInterface } from 'readline';
import type { BoardLiveChildParentsResultV1 } from '../../core/board/board-contract';
import type { CapacityHerdrMachineInput, CapacityHerdrObservationInput, CapacityHerdrWorkerInput } from '../../core/board/seats-dispatch/capacity';
import { isWorkerSeat } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { NOTIFY_SECRET_KEYS } from '../../core/decision/notify-secret-keys';
import { isRemoteHcAddress } from '../../core/terminal/hc-address';
import { withoutOsc7577Token } from './osc7577';
import { HERDR_APP_LABEL, RH_LABEL, hasRepoHarnessLabel, isHcAddress, validateRepoHarnessLabels, type HcLabels } from './herdr-labels';
import { runHcConnectRpc, runHcConnectRpcAsync, type HcConnectRpcInput, type HcConnectRpcOutcome } from './herdr-connect';
import { HC_MACHINE_NAME, HERDR_MACHINE_STATES, type HerdrMachineState } from '../../core/terminal/herdr-machine-state';
import { decodePosixLoad, decodeWindowsLoad, POSIX_LOAD_ARGV, WINDOWS_LOAD_ARGV, type MachineLoad } from '../../core/terminal/machine-load';

/**
 * herdr-core transport: typed `hc` CLI calls with `--json` and its event stream.
 * Every call is scoped to repo-harness terminals: lists and streams need a repo-harness label
 * filter, and calls on one terminal need its `t<n>` address and a repo-harness label on it.
 * hc (floor 0.1.23) reports no API generation in its CLI output; the shape validation below is the only guard.
 */
export const HERDR_CORE_TIMEOUT_MS = 10_000;
export const HERDR_CORE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export type HerdrCoreProgram = 'hc' | 'herdr-app';
export type HerdrCoreErrorReason =
  | 'missing' | 'timeout' | 'failed' | 'invalid_response' | 'nested' | 'invalid_labels' | 'invalid_address' | 'unowned';

export class HerdrCoreError extends Error {
  constructor(
    readonly program: HerdrCoreProgram,
    readonly reason: HerdrCoreErrorReason,
    /** The program's exit code, only for `failed`. */
    readonly exitCode?: number,
    /** hc's `error.kind` (for example `not_found`), when its stderr carried one. */
    readonly kind?: string,
    detail?: string,
  ) {
    super(`${program}_${reason}${exitCode === undefined ? '' : ` (exit ${exitCode})`}${detail ? `: ${detail}` : ''}`);
    this.name = 'HerdrCoreError';
  }
}

export interface HerdrCoreOptions {
  /** The environment for the child; `HC_SESSION` / `HC_SOCKET` select the core. Defaults to `process.env`. The notify secret keys never reach the child. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  /** Async reads and subscriptions stop and reap their child on abort. */
  readonly signal?: AbortSignal;
}

export interface HcStatus { readonly state: string; readonly app?: string; readonly kind?: string | null; readonly msg?: string }
export interface HcTerminalSummary { readonly address: string; readonly name: string | null; readonly state: 'live' | 'finished' }
export interface HcListTerminal extends HcTerminalSummary { readonly agent: string | null }
export interface HcForeground { readonly pid: number; readonly name: string; readonly argv: readonly string[]; readonly cwd: string }
export interface HcTerminal extends HcTerminalSummary {
  readonly labels: HcLabels;
  readonly status: HcStatus | null;
  /** Other OSC 7501 records keyed by id (e.g. Codex `startup/trust`); absent when hc omits it. */
  readonly records?: Readonly<Record<string, HcStatus>>;
  /** When the status word last changed, ms since the epoch; absent when hc omits it (schema default null). */
  readonly status_ms?: number | null;
  readonly turn: number;
  /** The terminal's working directory; absent when hc omits it. */
  readonly cwd?: string | null;
  /** The argument vector used to launch the terminal program. */
  readonly argv?: readonly string[] | null;
  /** The program's pid (it leads its own process group), not the holder's. */
  readonly pid: number | null;
  /** What runs in the terminal now; null once it has finished. */
  readonly foreground: HcForeground | null;
  /** Why the program ended (`exited`, `killed`, ...) or is pending. */
  readonly reason: string | null;
}
export interface HcSendResult { readonly started: boolean | null; readonly turn: number }
/** `complete` is false when part of the asked text may be missing; `why` names the reason (`working`, `blocked`, `error`). */
export interface HcReadResult { readonly text: string; readonly complete: boolean; readonly why: string | null }
export interface HcWaitResult { readonly ended: boolean; readonly reason: string; readonly turn: number; readonly status: HcStatus | null }
export type HcStreamItem =
  | { readonly type: 'snapshot'; readonly seq: number; readonly terminals: readonly HcTerminal[] }
  /** The subscriber fell behind: hc dropped events. Replace all state with these terminals; ignore later events whose seq is not above it. */
  | { readonly type: 'missed'; readonly seq: number; readonly terminals: readonly HcTerminal[] }
  /** A fact change. `data` is null for a `foreground` change when no process is in the foreground. */
  | { readonly type: 'event'; readonly seq: number; readonly terminal: string; readonly event: string; readonly data: Readonly<Record<string, unknown>> | null };
export interface HcEventStream { close(): void; readonly done: Promise<void> }
/** `hc server status`: the core that answers. `core.id` is permanent until the core state is wiped. */
export interface HcServerStatus {
  readonly version: string; readonly core: { readonly id: string; readonly name: string }; readonly live: number; readonly finished: number;
}

const NOTIFY_SECRET_KEY_SET: ReadonlySet<string> = new Set(NOTIFY_SECRET_KEYS);
const invalidResponse = (detail: string) => new HerdrCoreError('hc', 'invalid_response', undefined, undefined, detail);

function environment(program: HerdrCoreProgram, options: HerdrCoreOptions): NodeJS.ProcessEnv {
  const env = options.env ?? process.env;
  // A classic Herdr pane inside an hc terminal (or the reverse) is a nested multiplexer.
  if (env.HC_TERMINAL_ID && env.HERDR_ENV === '1') throw new HerdrCoreError(program, 'nested', undefined, undefined, 'HC_TERMINAL_ID and HERDR_ENV=1 are both set');
  // A call can start a stopped core. The core keeps this environment and gives it to every terminal it starts later.
  const platform = options.platform ?? process.platform;
  const child = withoutOsc7577Token(env, platform);
  const windows = platform === 'win32';
  for (const key of Object.keys(child)) {
    if (NOTIFY_SECRET_KEY_SET.has(windows ? key.toUpperCase() : key)) delete child[key];
  }
  return child;
}

/** Every labeled write and filter carries a repo-harness key, so repo-harness never touches unlabeled terminals. */
function labelArgs(labels: HcLabels): string[] {
  const validated = validateRepoHarnessLabels(labels);
  if (!validated.ok) throw new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, validated.detail);
  return validated.entries.flatMap(([key, value]) => ['--label', `${key}=${value}`]);
}

function address(value: string): string {
  if (!isHcAddress(value)) throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, `${JSON.stringify(value)} is not a t<n> address`);
  return value;
}

function parseObject(program: HerdrCoreProgram, text: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new HerdrCoreError(program, 'invalid_response', undefined, undefined, 'output is not JSON'); }
  if (!isRecord(value)) throw new HerdrCoreError(program, 'invalid_response', undefined, undefined, 'output is not a JSON object');
  return value;
}

/** hc reports `{error: {kind, message, hint}}` on stderr; Herdr.app reports `{error: "..."}` on stdout. */
function failure(program: HerdrCoreProgram, exitCode: number, output: string): HerdrCoreError {
  let value: unknown;
  try { value = JSON.parse(output); } catch { return new HerdrCoreError(program, 'failed', exitCode); }
  const error = isRecord(value) ? value.error : undefined;
  if (typeof error === 'string') return new HerdrCoreError(program, 'failed', exitCode, undefined, error);
  if (isRecord(error)) {
    return new HerdrCoreError(program, 'failed', exitCode,
      typeof error.kind === 'string' ? error.kind : undefined, typeof error.message === 'string' ? error.message : undefined);
  }
  return new HerdrCoreError(program, 'failed', exitCode);
}

function spawnError(program: HerdrCoreProgram, error: NodeJS.ErrnoException): HerdrCoreError {
  if (error.code === 'ENOENT') return new HerdrCoreError(program, 'missing', undefined, undefined, `${program} is not on PATH`);
  if (error.code === 'ETIMEDOUT') return new HerdrCoreError(program, 'timeout');
  return new HerdrCoreError(program, 'failed', undefined, undefined, error.code ?? error.message);
}

function timeoutOf(options: HerdrCoreOptions): number {
  const timeout = options.timeoutMs ?? HERDR_CORE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new RangeError('herdr_core_invalid_timeout');
  return timeout;
}

/** Validated timeout for sibling host-port calls inside hc-client. */
export function hcTimeoutMs(options: HerdrCoreOptions = {}): number {
  return timeoutOf(options);
}

/** One exit mapping for the sync and async calls, after a spawn error or timeout is ruled out. */
function settle(program: HerdrCoreProgram, status: number | null, signal: string | null, stdout: string, stderr: string): Record<string, unknown> {
  if (signal) throw new HerdrCoreError(program, 'failed', undefined, undefined, `ended by ${signal}`);
  // Without an error or a signal, Node always reports a numeric exit status.
  if (status !== 0) throw failure(program, status as number, program === 'hc' ? stderr : stdout);
  return parseObject(program, stdout);
}

function run(program: HerdrCoreProgram, args: readonly string[], options: HerdrCoreOptions): SpawnSyncReturns<Buffer> {
  const env = environment(program, options);
  const result: SpawnSyncReturns<Buffer> = spawnSync(program, [...args], {
    env, timeout: timeoutOf(options), killSignal: 'SIGKILL', shell: false, maxBuffer: HERDR_CORE_MAX_OUTPUT_BYTES, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw spawnError(program, result.error);
  return result;
}
function invoke(program: HerdrCoreProgram, args: readonly string[], options: HerdrCoreOptions): Record<string, unknown> {
  const result = run(program, args, options);
  return settle(program, result.status, result.signal, result.stdout.toString('utf8'), result.stderr.toString('utf8'));
}

/** Execute `herdr-app` with the shared environment sanitization, timeout and error mapping. */
export function invokeHerdrApp(args: readonly string[], options: HerdrCoreOptions = {}): Record<string, unknown> {
  return invoke('herdr-app', args, options);
}

async function invokeAsync(program: HerdrCoreProgram, args: readonly string[], options: HerdrCoreOptions): Promise<Record<string, unknown>> {
  const env = environment(program, options);
  const timeout = timeoutOf(options);
  if (options.signal?.aborted) throw new DOMException('hc read aborted', 'AbortError');
  const { error, stdout, stderr } = await new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>(resolve => {
    let result: { error: ExecFileException | null; stdout: string; stderr: string };
    const child = execFile(program, [...args], { env, timeout, signal: options.signal, killSignal: 'SIGKILL', shell: false, maxBuffer: HERDR_CORE_MAX_OUTPUT_BYTES, encoding: 'utf8' },
      (error, stdout, stderr) => { result = { error, stdout, stderr }; });
    // execFile reports abort before exit; the owner must wait for the child to close.
    child.once('close', () => resolve(result));
  });
  if (options.signal?.aborted) throw new DOMException('hc read aborted', 'AbortError');
  if (!error) return settle(program, 0, null, stdout, stderr);
  // A string code is a spawn or buffer error; `killed` without one is the timeout's SIGKILL.
  if (typeof error.code === 'string') throw spawnError(program, error as NodeJS.ErrnoException);
  if (error.killed) throw new HerdrCoreError(program, 'timeout');
  return settle(program, error.code ?? null, error.signal ?? null, stdout, stderr);
}

/** The one hc CLI executor; it stays private so that every exported call keeps the repo-harness scope. */
function hc(subcommand: string, args: readonly string[], options: HerdrCoreOptions): Record<string, unknown> {
  return invoke('hc', [subcommand, '--json', ...args], options);
}

/** One JSON-RPC 2.0 request over `hc connect` stdin/stdout; stays private beside `hc()` to keep repo-harness scope. */
function hcConnect(method: string, params: Readonly<Record<string, unknown>>, options: HerdrCoreOptions): Record<string, unknown> {
  return connectResult(runHcConnectRpc(connectInput(method, params, options)));
}

function connectInput(method: string, params: Readonly<Record<string, unknown>>, options: HerdrCoreOptions): HcConnectRpcInput {
  return { env: environment('hc', options), timeoutMs: timeoutOf(options), maxBuffer: HERDR_CORE_MAX_OUTPUT_BYTES, method, params };
}

function connectResult(outcome: HcConnectRpcOutcome): Record<string, unknown> {
  if (outcome.ok) return outcome.result;
  if (outcome.kind === 'spawn') throw spawnError('hc', outcome.error);
  if (outcome.kind === 'signal') throw new HerdrCoreError('hc', 'failed', undefined, undefined, `ended by ${outcome.signal}`);
  if (outcome.kind === 'exit') throw failure('hc', outcome.status, outcome.stderr);
  if (outcome.kind === 'rpc_error') throw new HerdrCoreError('hc', 'failed', undefined, outcome.errorKind, outcome.message);
  throw invalidResponse(outcome.detail);
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isPid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isMs = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const orNull = <T>(valid: (value: unknown) => value is T) => (value: unknown): value is T | null => value === null || valid(value);

/** The one rule for a field that the hc schema does not require: absent is undefined, present must be valid. */
function optional<T>(record: Readonly<Record<string, unknown>>, key: string, valid: (value: unknown) => value is T, where: string): T | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!valid(value)) throw invalidResponse(`${where} has an invalid ${key}`);
  return value;
}

function isArgv(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString);
}

function isForeground(value: unknown): value is HcForeground {
  return isRecord(value) && isPid(value.pid) && isString(value.name) && isString(value.cwd) && isArgv(value.argv);
}

function status(value: unknown, where: string): HcStatus | null {
  if (value === null) return null;
  if (!isRecord(value) || !isString(value.state)) throw invalidResponse(`${where} has an invalid status`);
  const app = optional(value, 'app', isString, `${where} status`);
  const kind = optional(value, 'kind', orNull(isString), `${where} status`);
  const msg = optional(value, 'msg', isString, `${where} status`);
  return { state: value.state, ...(app === undefined ? {} : { app }), ...(kind === undefined ? {} : { kind }), ...(msg === undefined ? {} : { msg }) };
}

function statusRecords(value: unknown, where: string): Readonly<Record<string, HcStatus>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalidResponse(`${where} has invalid records`);
  const records: Record<string, HcStatus> = {};
  for (const [id, entry] of Object.entries(value)) {
    const parsed = status(entry, `${where} records.${id}`);
    if (parsed === null) throw invalidResponse(`${where} records.${id} has an invalid status`);
    records[id] = parsed;
  }
  return records;
}

function terminalSummary(value: unknown, isAddress = isHcAddress): HcTerminalSummary {
  if (!isRecord(value) || !isString(value.address) || !isAddress(value.address) || (value.state !== 'live' && value.state !== 'finished')) {
    throw invalidResponse('terminal is missing address or state');
  }
  // `run` and `ls` rows omit the name of an unnamed terminal; `get` reports it as null.
  return { address: value.address, name: optional(value, 'name', orNull(isString), `terminal ${value.address}`) ?? null, state: value.state };
}

export function decodeLocalTerminal(value: unknown): HcTerminal {
  return decodeTerminal(value, isHcAddress);
}

function decodeTerminal(value: unknown, isAddress: (value: string) => boolean): HcTerminal {
  const summary = terminalSummary(value, isAddress);
  const record = value as Record<string, unknown>;
  const where = `terminal ${summary.address}`;
  const { labels } = record;
  if (!isRecord(labels) || !Object.values(labels).every(isString)) throw invalidResponse(`${where} has invalid labels`);
  if (!Number.isSafeInteger(record.turn)) throw invalidResponse(`${where} has an invalid turn`);
  const current = optional(record, 'foreground', orNull(isForeground), where) ?? null;
  const records = statusRecords(record.records, where);
  const statusMs = optional(record, 'status_ms', orNull(isMs), where);
  const cwd = optional(record, 'cwd', orNull(isString), where);
  const argv = optional(record, 'argv', orNull(isArgv), where);
  return {
    ...summary, labels: labels as HcLabels, status: status(record.status ?? null, where),
    ...(records === undefined ? {} : { records }),
    ...(statusMs === undefined ? {} : { status_ms: statusMs }), ...(cwd === undefined ? {} : { cwd }), turn: record.turn as number,
    ...(argv === undefined ? {} : { argv }),
    pid: optional(record, 'pid', orNull(isPid), where) ?? null,
    foreground: current === null ? null : { pid: current.pid, name: current.name, argv: [...current.argv], cwd: current.cwd },
    reason: optional(record, 'reason', orNull(isString), where) ?? null,
  };
}

function ownedTerminal(value: unknown, isAddress = isHcAddress): HcTerminal {
  const result = decodeTerminal(value, isAddress);
  if (!hasRepoHarnessLabel(result.labels)) {
    throw new HerdrCoreError('hc', 'unowned', undefined, undefined, `terminal ${result.address} has no repo-harness label`);
  }
  return result;
}

/** `hc --version`: the installed client version (`hc 0.1.20`). It reads no core and no terminal. */
export function hcVersion(options: HerdrCoreOptions = {}): string {
  const result = run('hc', ['--version'], options);
  if (result.signal || result.status !== 0) throw new HerdrCoreError('hc', 'failed', result.status ?? undefined);
  const match = /^hc ([0-9]+\.[0-9]+\.[0-9]+)\s*$/u.exec(result.stdout.toString('utf8'));
  if (!match) throw invalidResponse('version output is not "hc x.y.z"');
  return match[1]!;
}

export const HC_SKILL_TIMEOUT_MS = 5_000;

export type HcSkillManualResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: string };

/** `hc --skill`: read the upstream hc manual through the shared sanitized environment and bounded timeout. */
export function readHcSkillManual(options: HerdrCoreOptions = {}): HcSkillManualResult {
  let result: SpawnSyncReturns<Buffer>;
  try {
    result = run('hc', ['--skill'], { ...options, timeoutMs: options.timeoutMs ?? HC_SKILL_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof HerdrCoreError) return { ok: false, reason: error.message };
    throw error;
  }
  if (result.status !== 0) {
    const stderr = result.stderr.toString('utf8').trim();
    const reason = stderr || (result.signal ? `signal ${result.signal}` : `exit ${result.status}`);
    return { ok: false, reason };
  }
  return { ok: true, stdout: result.stdout.toString('utf8') };
}

/** `hc get`: one terminal by its `t<n>` address. A terminal without a repo-harness label is refused (`unowned`). */
export function hcGet(terminalAddress: string, options: HerdrCoreOptions = {}): HcTerminal {
  return ownedTerminal(hc('get', ['--', address(terminalAddress)], options));
}

/** `hcGet` without blocking the event loop, for the Supervisor daemon's wake checks. */
export async function hcGetAsync(terminalAddress: string, options: HerdrCoreOptions = {}): Promise<HcTerminal> {
  return ownedTerminal(await invokeAsync('hc', ['get', '--json', '--', address(terminalAddress)], options));
}

/**
 * `hc run --bg`: start argv in a new terminal that carries `labels`. By default the caller's terminal is its
 * parent and the child ends with it; `noParent` starts it without a parent, so it outlives the caller. `parent` names
 * another parent terminal; with `outliveParent` the child keeps running when that parent's program ends. `keep` passes `--keep`.
 */
export function hcRun(input: {
  readonly argv: readonly [string, ...string[]]; readonly labels: HcLabels; readonly name?: string; readonly cwd?: string; readonly noParent?: boolean;
  readonly parent?: string; readonly outliveParent?: boolean; readonly keep?: boolean;
}, options: HerdrCoreOptions = {}): HcTerminalSummary {
  const args = ['--bg', ...labelArgs(input.labels)];
  if (input.name !== undefined) args.push('--name', input.name);
  if (input.cwd !== undefined) args.push('--cwd', input.cwd);
  if (input.noParent) args.push('--no-parent');
  if (input.parent !== undefined) args.push('--parent', input.parent);
  if (input.outliveParent) args.push('--outlive-parent');
  if (input.keep) args.push('--keep');
  return terminalSummary(hc('run', [...args, '--', ...input.argv], options));
}

/** The login shell of this machine in a new terminal without a parent. hc removes the terminal when the shell ends. */
export async function hcOpenShellAsync(input: { readonly labels: HcLabels; readonly cwd: string }, options: HerdrCoreOptions = {}): Promise<HcTerminalSummary> {
  return terminalSummary(await invokeAsync('hc', ['run', '--json', '--bg', '--no-parent', '--rm', ...labelArgs(input.labels), '--cwd', input.cwd], options));
}

export interface HcListOptions extends HerdrCoreOptions {
  /** `--all`: finished terminals too, not only live ones. */
  readonly all?: boolean;
}

function listArgs(labels: HcLabels, options: HcListOptions): string[] {
  return [...labelArgs(labels), ...(options.all ? ['--all'] : [])];
}

/** `hc ls --label`: terminals that carry every label, live only unless `all`. The filter must hold a repo-harness label. */
export function hcList(labels: HcLabels, options: HcListOptions = {}): HcListTerminal[] {
  return listResult(hc('ls', listArgs(labels, options), options));
}

/** `hc connect` `terminal.list`: full terminal records carrying every label, live only unless `all`. Requires a repo-harness label. */
export function hcListTerminals(labels: HcLabels, options: HcListOptions = {}): HcTerminal[] {
  const validated = validateRepoHarnessLabels(labels);
  if (!validated.ok) throw new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, validated.detail);
  const result = hcConnect('terminal.list', { all: options.all === true, labels: Object.fromEntries(validated.entries) }, options);
  if (!Array.isArray(result.terminals)) throw invalidResponse('terminal.list has no terminals array');
  return result.terminals.filter(value => !isRemoteTerminal(value)).map(row => ownedTerminal(row));
}

/** `hcList` without blocking the event loop, for long-running readers such as `operator serve`. */
export async function hcListAsync(labels: HcLabels, options: HcListOptions = {}): Promise<HcListTerminal[]> {
  return listResult(await invokeAsync('hc', ['ls', '--json', ...listArgs(labels, options)], options));
}

function listResult(result: Record<string, unknown>): HcListTerminal[] {
  if (!Array.isArray(result.terminals)) throw invalidResponse('ls has no terminals array');
  return result.terminals.filter(value => !isRemoteTerminal(value)).map(value => ({
    ...terminalSummary(value), agent: optional(value, 'agent', orNull(isString), `terminal ${value.address}`) ?? null,
  }));
}

function isRemoteTerminal(value: unknown): boolean {
  return isRecord(value) && isString(value.address) && isRemoteHcAddress(value.address);
}

const VERSION = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/u;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * `hc server status` without blocking the event loop: the version and identity of the core that answers. It reads
 * no terminal. Like every hc call, it starts the core when it is stopped.
 */
export async function hcServerStatusAsync(options: HerdrCoreOptions = {}): Promise<HcServerStatus> {
  const result = await invokeAsync('hc', ['server', 'status', '--json'], options);
  const { core } = result;
  if (!isString(result.version) || !VERSION.test(result.version)) throw invalidResponse('server status has an invalid version');
  if (!isRecord(core) || !isString(core.id) || !core.id || !isString(core.name)) throw invalidResponse('server status has an invalid core');
  if (!isCount(result.live) || !isCount(result.finished)) throw invalidResponse('server status has invalid terminal counts');
  return { version: result.version, core: { id: core.id, name: core.name }, live: result.live, finished: result.finished };
}

/** The `k=v` arguments of `hc label`, checked with the label rules. */
export function hcLabelPairs(labels: HcLabels): string[] {
  return labelArgs(labels).filter((_, index) => index % 2 === 1);
}

/**
 * `hc label`: set repo-harness labels on a terminal that `herdrAppDo('tab.new' | 'pane.split')` just created.
 * That terminal has no labels yet, so this is the one call that does not first require a repo-harness label;
 * use it only with the `t<n>` address that the placement returned, or with `HC_TERMINAL_ID` inside that terminal
 * (`rh seats label`, #1695).
 */
export function hcLabel(terminalAddress: string, labels: HcLabels, options: HerdrCoreOptions = {}): HcTerminal {
  return ownedTerminal(hc('label', ['--', address(terminalAddress), ...hcLabelPairs(labels)], options));
}

function parseSendResult(result: Record<string, unknown>): HcSendResult {
  if (!(result.started === null || typeof result.started === 'boolean') || !Number.isSafeInteger(result.turn)) {
    throw invalidResponse('send has an invalid started or turn');
  }
  return { started: result.started, turn: result.turn as number };
}

/** `hc send`: paste text into a repo-harness terminal and press Enter. hc refuses a blocked program (exit 9). */
export function hcSend(terminalAddress: string, text: string, options: HerdrCoreOptions = {}): HcSendResult {
  const target = hcGet(terminalAddress, options).address;
  return parseSendResult(hc('send', ['--', target, text], options));
}

/**
 * `hc send` to a target the caller already checked for ownership and idle state, without blocking the event loop.
 * With `onlyIdle`, hc refuses any other status word (`status_mismatch`).
 */
export async function hcSendToVerifiedAsync(target: string, text: string, options: HerdrCoreOptions = {}, onlyIdle = false): Promise<HcSendResult> {
  return parseSendResult(await invokeAsync('hc', ['send', '--json', ...(onlyIdle ? ['--if', 'idle'] : []), '--', target, text], options));
}

/** `hcSend` without blocking the event loop, for the operator. */
export async function hcSendAsync(terminalAddress: string, text: string, options: HerdrCoreOptions = {}): Promise<HcSendResult> {
  return hcSendToVerifiedAsync((await hcGetAsync(terminalAddress, options)).address, text, options);
}

/**
 * `hc keys`: press named keys in a repo-harness terminal. A single character is its own key name. Unlike `send`,
 * no envelope wraps the keys, so a program reads them as typed input (a slash command, a shell line).
 */
export function hcKeys(terminalAddress: string, keys: readonly string[], options: HerdrCoreOptions = {}): { readonly turn: number } {
  const target = hcGet(terminalAddress, options).address;
  const result = hc('keys', ['--', target, ...keys], options);
  if (!Number.isSafeInteger(result.turn)) throw invalidResponse('keys has an invalid turn');
  return { turn: result.turn as number };
}

/** `hc read`: the screen plus `lines` of history of a repo-harness terminal, and whether the text is complete. */
export function hcRead(terminalAddress: string, lines = 0, options: HerdrCoreOptions = {}): HcReadResult {
  if (!Number.isSafeInteger(lines) || lines < 0) throw new RangeError('herdr_core_invalid_lines');
  const target = hcGet(terminalAddress, options).address;
  const result = hc('read', ['--lines', String(lines), '--', target], options);
  if (!isString(result.text) || typeof result.complete !== 'boolean') throw invalidResponse('read has an invalid text or complete');
  return { text: result.text, complete: result.complete, why: optional(result, 'why', orNull(isString), `read ${target}`) ?? null };
}

/**
 * `hc wait`: wait until a repo-harness terminal stops working, at most `seconds`. hc ends the wait itself
 * (`ended: false`, reason `timeout`); the process timeout is that wait plus the transport timeout.
 */
export function hcWait(terminalAddress: string, seconds: number, options: HerdrCoreOptions = {}): HcWaitResult {
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new RangeError('herdr_core_invalid_wait');
  const target = hcGet(terminalAddress, options).address;
  const result = hc('wait', ['--timeout', String(seconds), '--', target], { ...options, timeoutMs: seconds * 1000 + timeoutOf(options) });
  // Unlike `get`, `wait` prints the status as its state string (hc 0.1.18), or null.
  const state = result.status ?? null;
  if (typeof result.ended !== 'boolean' || !isString(result.reason) || !Number.isSafeInteger(result.turn) || !(state === null || isString(state))) {
    throw invalidResponse('wait has an invalid ended, reason, turn or status');
  }
  return { ended: result.ended, reason: result.reason, turn: result.turn as number, status: state === null ? null : { state } };
}

/** `hc kill`: end a repo-harness terminal's program (hangup, then escalate). Returns the terminal as hc observed it. */
export function hcKill(terminalAddress: string, options: HerdrCoreOptions = {}): HcTerminal {
  const target = hcGet(terminalAddress, options).address;
  return decodeLocalTerminal(hc('kill', ['--', target], options));
}

/** `hcKill` without blocking the event loop, for the operator. */
export async function hcKillAsync(terminalAddress: string, options: HerdrCoreOptions = {}): Promise<HcTerminal> {
  const target = (await hcGetAsync(terminalAddress, options)).address;
  return decodeLocalTerminal(await invokeAsync('hc', ['kill', '--json', '--', target], options));
}

/** `hc rm`: remove a finished repo-harness terminal. hc refuses a live one (kind `live`). Returns the removed address. */
export function hcRm(terminalAddress: string, options: HerdrCoreOptions = {}): string {
  const target = hcGet(terminalAddress, options).address;
  const result = hc('rm', ['--', target], options);
  if (!isString(result.removed)) throw invalidResponse('rm has no removed address');
  return result.removed;
}

/** One `hc events --json` line. A heartbeat (every 15 s by default) only proves the stream is alive: null. */
function streamItem(line: string): HcStreamItem | null {
  const value = parseObject('hc', line);
  if (Array.isArray(value.terminals) && Number.isSafeInteger(value.seq)) {
    return { type: 'snapshot', seq: value.seq as number, terminals: value.terminals.filter(row => !isRemoteTerminal(row)).map(decodeLocalTerminal) };
  }
  const params = value.params;
  if (value.method === 'event' && isRecord(params) && isString(params.terminal) && isRemoteHcAddress(params.terminal)) return null;
  if (!isRecord(params) || !Number.isSafeInteger(params.seq)) throw invalidResponse('event line has no params.seq');
  const seq = params.seq as number;
  if (value.method === 'heartbeat') return null;
  if (value.method === 'missed' && Array.isArray(params.terminals)) {
    return { type: 'missed', seq, terminals: params.terminals.filter(row => !isRemoteTerminal(row)).map(decodeLocalTerminal) };
  }
  if (value.method === 'event' && isString(params.terminal) && isHcAddress(params.terminal) && isString(params.type)
    && (isRecord(params.data) || (params.data === null && params.type === 'foreground'))) {
    return { type: 'event', seq, terminal: params.terminal, event: params.type, data: params.data };
  }
  throw invalidResponse('event line is not a snapshot, heartbeat, missed or event');
}

/**
 * `hc events --json --label`: a snapshot of the labeled terminals, then each change, and a `missed` snapshot
 * when the subscriber fell behind. Heartbeats are consumed here and never reach `onItem`. The filter must hold a
 * repo-harness label. The stream has no command timeout. `done` resolves after `close()` or a clean exit. It
 * rejects with a HerdrCoreError, or with the error that `onItem` threw; either stops the hc child.
 */
export function hcEvents(labels: HcLabels, onItem: (item: HcStreamItem) => void, options: HerdrCoreOptions = {}): HcEventStream {
  const env = environment('hc', options);
  const child = spawn('hc', ['events', '--json', ...labelArgs(labels)], { env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let closed = false, failed: unknown, stderr = '';
  const stop = (error?: unknown) => { failed ??= error; if (!closed) { closed = true; child.kill('SIGKILL'); } };
  const abort = () => stop();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < HERDR_CORE_MAX_OUTPUT_BYTES) stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', line => {
    if (closed) return;
    try {
      const item = streamItem(line);
      if (item) onItem(item);
    } catch (error) { stop(error); }
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', error => { failed ??= spawnError('hc', error); closed = true; });
    child.once('close', (code, signal) => {
      options.signal?.removeEventListener('abort', abort);
      if (failed !== undefined) reject(failed);
      else if (closed || code === 0) resolve();
      else reject(code === null ? new HerdrCoreError('hc', 'failed', undefined, undefined, `ended by ${signal}`) : failure('hc', code, stderr));
    });
  });
  return { close: () => stop(), done };
}

const HERDR_ID_VALUE = /^[\x21-\x7e]{1,256}$/u;

function validatedLocalHerdrId(id: string, machine: string | null): string {
  const local = machine !== null && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id;
  if (!HERDR_ID_VALUE.test(local)) throw new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, 'invalid herdr.space or herdr.tab label');
  return local;
}

/**
 * Start a background `hc run` terminal labeled with `herdr.space` and `herdr.tab` for Herdr.app adoption into an
 * existing `< 3` pane tab. Keeps `hc()` private while validating tab placement fields before spawning.
 */
export function hcRunForHerdrTab(
  input: {
    readonly space: string;
    readonly tabId: string;
    readonly folder: string;
    readonly machine: string | null;
    readonly argv: readonly [string, ...string[]];
  },
  isValidAddress: (value: string) => boolean,
  options: HerdrCoreOptions = {},
): string {
  if (input.folder.length === 0 || input.folder.includes('\0')) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split cwd is empty or contains a NUL byte');
  }
  const { machine } = input;
  if (machine !== null && (!HERDR_ID_VALUE.test(machine) || machine.startsWith('-') || machine.includes('/'))) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, `invalid Herdr machine ${JSON.stringify(machine)}`);
  }
  if (input.argv.length === 0) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split argv cannot be empty');
  }
  const localSpace = validatedLocalHerdrId(input.space, machine);
  const localTab = validatedLocalHerdrId(input.tabId, machine);
  const args = [
    '--bg', '--keep', '--no-parent',
    ...(machine === null ? [] : ['--on', machine]),
    '--cwd', input.folder,
    '--label', `${HERDR_APP_LABEL.space}=${localSpace}`,
    '--label', `${HERDR_APP_LABEL.tab}=${localTab}`,
    '--', ...input.argv,
  ];
  const created = hc('run', args, options);
  if (!isString(created.address) || !isValidAddress(created.address) || (created.state !== 'live' && created.state !== 'finished')) {
    throw invalidResponse('terminal is missing address or state');
  }
  return created.address;
}

/** Local `t<n>` address, or remote `<machine>/.../t<n>` with non-empty parts, no whitespace/control bytes, and a valid local tail. */
function isLocalOrRemoteHcAddress(value: string): boolean {
  if (isHcAddress(value)) return true;
  if (!isRemoteHcAddress(value) || /[\x00-\x1f\x7f\s]/u.test(value)) return false;
  const parts = value.split('/');
  return parts.length >= 2 && parts.every(part => part.length > 0) && isHcAddress(parts[parts.length - 1]!);
}

/**
 * Narrow read-only child lookup for `rh board reap` (#3738): lists live terminals in one `hc connect` `terminal.list`
 * RPC, fails closed if any configured machine is not connected, and returns candidate parents with a live child whose
 * `die_with_parent` is true. Skips repo-harness label ownership because a child terminal may carry no repo-harness label.
 */
export function hcReadLiveChildParents(candidates: readonly string[], options: HerdrCoreOptions = {}): BoardLiveChildParentsResultV1 {
  try {
    const candidateSet = new Set(candidates.map(address));
    if (candidateSet.size === 0) return { status: 'observed', parents: new Set<string>() };
    const list = hcConnect('terminal.list', { all: false }, options);
    if (list.machines !== undefined) {
      if (!Array.isArray(list.machines)) throw invalidResponse('terminal.list has an invalid machines array');
      for (const entry of list.machines) {
        if (!isRecord(entry) || !isString(entry.state)) throw invalidResponse('terminal.list machine entry has an invalid state');
        if (entry.state !== 'connected') return { status: 'unavailable', reason: 'hc_machine_disconnected' };
      }
    }
    if (!Array.isArray(list.terminals)) throw invalidResponse('terminal.list has no terminals array');
    const parents = new Set<string>();
    for (const row of list.terminals) {
      if (!isRecord(row) || !isString(row.address) || !isLocalOrRemoteHcAddress(row.address)
        || (row.state !== 'live' && row.state !== 'finished')) {
        throw invalidResponse('terminal.list row is missing a valid address or state');
      }
      const { parent } = row;
      if (parent === undefined || (parent !== null && (!isString(parent) || !isLocalOrRemoteHcAddress(parent)))) {
        throw invalidResponse(`terminal ${row.address} is missing or has an invalid parent`);
      }
      if (row.state === 'live' && isString(parent) && candidateSet.has(parent)) {
        if (typeof row.die_with_parent !== 'boolean') {
          throw invalidResponse(`terminal ${row.address} is missing or has an invalid die_with_parent`);
        }
        if (row.die_with_parent) parents.add(parent);
      }
    }
    return { status: 'observed', parents };
  } catch (error) {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` };
    throw error;
  }
}

export interface HcLocalLiveTerminal {
  readonly address: string;
  readonly labels: HcLabels;
  readonly cwd: string | null;
  readonly foregroundCwd: string | null;
}

/**
 * Narrow read-only live local terminal inventory for Herdr space selection (#4174): lists live local terminals in one
 * `hc connect` `terminal.list` RPC without requiring repo-harness labels (spaces may hold unlabeled user terminals).
 * Remote and finished terminals are skipped; malformed local rows fail closed with `HerdrCoreError`.
 */
export function hcReadLocalLiveTerminals(options: HerdrCoreOptions = {}): HcLocalLiveTerminal[] {
  const list = hcConnect('terminal.list', { all: false }, options);
  if (!Array.isArray(list.terminals)) throw invalidResponse('terminal.list has no terminals array');
  const terminals: HcLocalLiveTerminal[] = [];
  for (const row of list.terminals) {
    if (isRemoteTerminal(row)) continue;
    if (!isRecord(row) || !isString(row.address) || !isHcAddress(row.address) || (row.state !== 'live' && row.state !== 'finished')) {
      throw invalidResponse('terminal.list row is missing a valid address or state');
    }
    if (row.state !== 'live') continue;
    const where = `terminal ${row.address}`;
    const { labels } = row;
    if (!isRecord(labels) || !Object.values(labels).every(isString)) throw invalidResponse(`${where} has invalid labels`);
    const cwd = optional(row, 'cwd', orNull(isString), where) ?? null;
    const foreground = optional(row, 'foreground', orNull(isForeground), where) ?? null;
    terminals.push({
      address: row.address,
      labels: labels as HcLabels,
      cwd,
      foregroundCwd: foreground?.cwd ?? null,
    });
  }
  return terminals;
}

/**
 * Read-only Herdr inventory for the capacity snapshot (#3976). Runs one `hc connect` `terminal.list` RPC first and
 * invokes `readSpaceNames` only after it succeeds so unavailable `hc` returns `null` without calling `herdr-app`.
 */
export function hcReadCapacityObservation(
  options: HerdrCoreOptions,
  allowedMachineAliases: readonly string[],
  readSpaceNames: () => ReadonlyMap<string, string>,
): CapacityHerdrObservationInput | null {
  let list: Record<string, unknown>;
  try {
    list = hcConnect('terminal.list', { all: false }, options);
  } catch (error) {
    if (error instanceof HerdrCoreError) return null;
    throw error;
  }

  const machines: CapacityHerdrMachineInput[] = [];
  if (Array.isArray(list.machines)) {
    for (const entry of list.machines) {
      if (!isRecord(entry) || !isString(entry.name) || !isString(entry.state)) continue;
      machines.push({ name: entry.name, online: entry.state === 'connected' });
    }
  }

  const allowedMachines = new Set(allowedMachineAliases);
  const spaceNamesById = readSpaceNames();

  const workers: CapacityHerdrWorkerInput[] = [];
  if (!Array.isArray(list.terminals)) return { machines, workers, local_inventory_complete: false };
  let localInventoryComplete = true;
  for (const row of list.terminals) {
    if (!isRecord(row) || !isString(row.address)) {
      localInventoryComplete = false;
      continue;
    }
    const terminalAddress = row.address;
    const separator = terminalAddress.indexOf('/');
    const machine = separator === -1 ? null : terminalAddress.slice(0, separator);
    if (machine !== null && !allowedMachines.has(machine)) continue;
    if (!isHcAddress(terminalAddress.slice(separator + 1)) || (row.state !== 'live' && row.state !== 'finished')) {
      if (machine === null) localInventoryComplete = false;
      continue;
    }
    if (row.state === 'finished') continue;
    let detail: HcTerminal;
    try {
      detail = ownedTerminal(row, value => value === terminalAddress);
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
      if (machine === null && error.reason !== 'unowned') localInventoryComplete = false;
      continue;
    }
    if (detail.state !== 'live' || detail.labels[RH_LABEL.service] !== undefined) continue;
    const seat = detail.labels[RH_LABEL.seat];
    if (seat === undefined || !isWorkerSeat(seat)) continue;
    const spaceId = detail.labels[HERDR_APP_LABEL.space] ?? null;
    workers.push({
      machine,
      ...(machine === null ? { address: detail.address, repository_id: detail.labels[RH_LABEL.repository] } : {}),
      space_id: spaceId,
      space_name: spaceId === null ? null : (spaceNamesById.get(`${machine ?? ''}/${spaceId}`) ?? null),
      issue: detail.labels[RH_LABEL.issue] ?? null,
      status: detail.status?.state ?? null,
      status_ms: detail.status_ms ?? null,
    });
  }

  return { machines, workers, local_inventory_complete: localInventoryComplete };
}

/** One machine that this core has added, and the live repo-harness seats on it. */
export interface HcMachine {
  readonly name: string; readonly host: string; readonly state: HerdrMachineState; readonly version: string;
  /** Since when it is not connected, ms since the epoch. */
  readonly since_ms: number | null; readonly seats: number;
}
export interface HcMachines { readonly local_seats: number; readonly machines: readonly HcMachine[] }

/**
 * The machines of this core with the count of live seats on each, from one `hc connect` `terminal.list`. It leaves out
 * the machines that the owner added as hidden, and never returns how a machine is reached: a custom command can hold a secret.
 */
export async function hcMachinesAsync(options: HerdrCoreOptions = {}): Promise<HcMachines> {
  const list = connectResult(await runHcConnectRpcAsync(connectInput('terminal.list', { all: false }, options)));
  if (!Array.isArray(list.terminals) || !Array.isArray(list.machines)) throw invalidResponse('terminal.list has no terminals or machines array');
  const seats = new Map<string | null, number>();
  for (const row of list.terminals) {
    if (!isRecord(row) || !isString(row.address) || !isRecord(row.labels)) throw invalidResponse('terminal.list row is missing an address or labels');
    if (row.state !== 'live' || row.labels[RH_LABEL.seat] === undefined || row.labels[RH_LABEL.service] !== undefined) continue;
    const separator = row.address.indexOf('/');
    const machine = separator === -1 ? null : row.address.slice(0, separator);
    seats.set(machine, (seats.get(machine) ?? 0) + 1);
  }
  const machines = list.machines.flatMap((row: unknown): HcMachine[] => {
    if (!isRecord(row) || !isString(row.name) || !HC_MACHINE_NAME.test(row.name) || !isString(row.host) || !isString(row.version)) {
      throw invalidResponse('terminal.list machine is missing a valid name, host or version');
    }
    const where = `machine ${row.name}`;
    const state = HERDR_MACHINE_STATES.find(known => known === row.state);
    if (state === undefined) throw invalidResponse(`${where} has an invalid state`);
    if (optional(row, 'temporary', (value): value is boolean => typeof value === 'boolean', where) === true) return [];
    return [{ name: row.name, host: row.host, state, version: row.version,
      since_ms: optional(row, 'since_ms', orNull(isMs), where) ?? null, seats: seats.get(row.name) ?? 0 }];
  });
  return { local_seats: seats.get(null) ?? 0, machines };
}

export interface HcMachineRun { readonly code: number; readonly stdout: string; readonly stderr: string }

/** hc ends a command on another machine after at most this many seconds. */
export const HC_MACHINE_EXEC_MAX_S = 600;

/** `hc connect` `machine.exec`: run argv on a machine that this core has added, without a terminal, and wait for its end. */
export async function hcMachineExecAsync(name: string, argv: readonly string[], timeoutS: number, options: HerdrCoreOptions = {}): Promise<HcMachineRun> {
  if (!HC_MACHINE_NAME.test(name)) throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, `invalid Herdr machine ${JSON.stringify(name)}`);
  const result = connectResult(await runHcConnectRpcAsync(connectInput('machine.exec', { on: name, argv, timeout: timeoutS },
    { ...options, timeoutMs: options.timeoutMs ?? (timeoutS + 5) * 1000 })));
  if (result.timed_out === true) throw new HerdrCoreError('hc', 'timeout');
  if (!isString(result.stdout) || !isString(result.stderr) || !Number.isSafeInteger(result.code)) throw invalidResponse('machine.exec has no code, stdout or stderr');
  const text = (encoded: string) => Buffer.from(encoded, 'base64').toString('utf8');
  return { code: result.code as number, stdout: text(result.stdout), stderr: text(result.stderr) };
}

/** A Windows machine needs 3 to 5 s, and its first answer after a pause was seen at 10 s. */
const MACHINE_LOAD_TIMEOUT_S = 15;

/**
 * The load of one machine that this core has added. It runs only the two fixed scripts, which read and change nothing,
 * without a terminal. A machine with no usable `sh` gets the PowerShell one. A script that gives no answer in time runs
 * once more: the first PowerShell after a long pause can do that, and the next one answers in 3 s.
 */
export async function hcMachineLoadAsync(name: string, options: HerdrCoreOptions = {}): Promise<MachineLoad> {
  const exec = async (argv: readonly string[]): Promise<string> => (await hcMachineExecAsync(name, argv, MACHINE_LOAD_TIMEOUT_S, options)).stdout;
  const twice = (argv: readonly string[]): Promise<string> => exec(argv).catch((error: unknown) => {
    if (error instanceof HerdrCoreError && error.reason === 'timeout') return exec(argv);
    throw error;
  });
  const posix = await twice(POSIX_LOAD_ARGV).then(decodePosixLoad, (error: unknown) => {
    if (error instanceof HerdrCoreError && error.kind === 'spawn_failed') return null;
    throw error;
  });
  const load = posix ?? decodeWindowsLoad(await twice(WINDOWS_LOAD_ARGV));
  if (load === null) throw invalidResponse(`machine ${name} gave a load in another form`);
  return load;
}
