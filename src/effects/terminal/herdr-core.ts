import { execFile, spawn, spawnSync, type ExecFileException, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'child_process';
import { dlopen, ptr } from 'bun:ffi';
import { createInterface } from 'readline';
import { realpathSync } from 'fs';
import { basename, dirname } from 'path';
import type {
  AdvisorTimerHostPortsV1,
  AdvisorTimerTerminalV1,
  AttentionHostFailureV1,
  AttentionHostPortsV1,
  AttentionWatcherV1,
} from '../../core/board/attention-delivery';
import type { BoardHostPortsV1, BoardLiveChildParentsResultV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board';
import type { CapacityHerdrMachineInput, CapacityHerdrObservationInput, CapacityHerdrWorkerInput } from '../../core/board/capacity';
import { isWorkerSeat } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { NOTIFY_SECRET_KEYS } from '../../core/decision/notify-secret-keys';
import { HC_LOCAL_ADDRESS, isRemoteHcAddress } from '../../core/terminal/hc-address';
import { parseWindowsFiletime, readSessionProcessIdentity } from './task-session-io';
import { configuredGitBinary, resolveGitCommonDirectory } from '../git/common-directory';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { withoutOsc7577Token } from './osc7577';

/**
 * herdr-core transport: typed `hc` CLI calls with `--json`, its event stream, and `herdr-app do` for pane
 * placement. Every call is scoped to repo-harness terminals: lists and streams need a repo-harness label
 * filter, and calls on one terminal need its `t<n>` address and a repo-harness label on it.
 * hc (floor 0.1.23) reports no API generation in its CLI output; the shape validation below is the only guard.
 */
export const HERDR_CORE_TIMEOUT_MS = 10_000;
/** Default timeout for `hc send` in `rh board advisor-timer --watch` (exceeds hc's 60 s wait while input is typed). */
export const ADVISOR_TIMER_SEND_TIMEOUT_MS = 60_000 + HERDR_CORE_TIMEOUT_MS;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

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

export const HERDR_SPACE_MISSING_CODE = 'seat_space_missing' as const;

/** No local Herdr.app space has a folder in the repository of the seat folder (#4067). */
export class HerdrSpaceMissingError extends Error {
  readonly code = HERDR_SPACE_MISSING_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'HerdrSpaceMissingError';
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

export type HcLabels = Readonly<Record<string, string>>;
export interface HcStatus { readonly state: string; readonly app?: string; readonly kind?: string | null; readonly msg?: string }
export interface HcTerminalSummary { readonly address: string; readonly name: string | null; readonly state: 'live' | 'finished' }
export interface HcListTerminal extends HcTerminalSummary { readonly agent: string | null }
export interface HcForeground { readonly pid: number; readonly name: string; readonly argv: readonly string[]; readonly cwd: string }
export interface HcTerminal extends HcTerminalSummary {
  readonly labels: HcLabels;
  readonly status: HcStatus | null;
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

/**
 * The Herdr.app commands that place panes; every other path goes through hc. `terminal.keep` gives a running
 * terminal without a pane a pane in the person's window (a new tab, or `place` "right" / "down").
 */
export type HerdrAppPlacement = 'tab.new' | 'pane.split' | 'pane.close' | 'terminal.keep';
export type HerdrSeatPlacementCommand = 'tab.new' | 'hc.run';

/** Maximum side-by-side panes packed into one Herdr.app tab before opening `<base> 2`, `<base> 3`, etc. */
export const MAX_PANES_PER_TAB = 3;

export interface HerdrAppTerminal {
  readonly terminal: string;
  readonly pane: string;
  readonly name: string | null;
  readonly status: string | null;
  readonly app: string | null;
}

export interface HerdrAppTab {
  readonly id: string;
  readonly name: string | null;
  readonly active: boolean;
  readonly terminals: readonly HerdrAppTerminal[];
  readonly paneCount: number;
  /** Remote machine name from the enclosing space in `herdr-app ls`, when non-local. */
  readonly machine?: string | null;
}

export interface HerdrAppSpace {
  readonly id: string;
  readonly name: string;
  readonly folder: string | null;
  readonly machine: string | null;
  readonly active: boolean;
  readonly tabs: readonly HerdrAppTab[];
}

export interface HerdrAppListResult {
  readonly spaces: readonly HerdrAppSpace[];
}

export interface HerdrPlacementPlanInput {
  readonly tabs: readonly HerdrAppTab[];
  readonly baseTabName: string | null;
  readonly preferredTerminals?: readonly string[];
}

export type HerdrPlacementDecision =
  | { readonly action: 'pane.split'; readonly pane: string; readonly tabId: string; readonly tabName: string | null }
  | { readonly action: 'tab.new'; readonly name: string | null };

export interface HerdrSeatPlacementInput {
  readonly space: string;
  readonly folder: string;
  readonly argv: readonly string[];
  /** Optional initial prompt for runtimes that accept a positional interactive prompt (`claude`, `pi`, `codex`). Omit for `agy` (`-i`) and `codex exec`. */
  readonly task?: string;
  /** Only applies to `tab.new`; core tab adoption (`hc.run`) keeps background focus and takes no `focus` flag. */
  readonly focus?: boolean;
  readonly baseTabName: string | null;
  readonly tabs: readonly HerdrAppTab[];
  readonly preferredTerminals?: readonly string[];
}

export type HerdrSeatPlacement =
  | {
      readonly command: 'hc.run';
      readonly space: string;
      readonly tabId: string;
      readonly pane: string;
      readonly folder: string;
      readonly machine: string | null;
      readonly argv: readonly [string, ...string[]];
      readonly tabName: string | null;
    }
  | { readonly command: 'tab.new'; readonly args: Readonly<Record<string, unknown>>; readonly tabName: string | null };

/** The repo-harness label keys; the only source for every surface that writes or filters hc labels. */
export const RH_LABEL = {
  role: 'repo-harness.role',
  task: 'repo-harness.task',
  request: 'repo-harness.request',
  repository: 'repo-harness.repository',
  harness: 'repo-harness.harness',
  notify: 'repo-harness.notify',
  /** Seat labels, written at seat launch (#1473) and read by the board (#1505). */
  seat: 'repo-harness.seat',
  issue: 'repo-harness.issue',
  pr: 'repo-harness.pr',
  agyReview: 'repo-harness.agy-review',
  parent: 'repo-harness.parent',
  /** The owner decision URL that lifted the Claude quota reservation for one seat launch (#2769). */
  ownerException: 'repo-harness.owner-exception',
  /** A resident repo-harness program that is not a seat (#1509). */
  service: 'repo-harness.service',
} as const;
/** The keys that Herdr.app writes on a terminal that it shows in a pane: its space, its tab, and the `space / tab` text. hc projects `where` as a top-level field only in `ls`. */
export const HERDR_APP_LABEL = { space: 'herdr.space', tab: 'herdr.tab', where: 'where' } as const;
/** `repo-harness.role` values. A surface that needs a new role adds it here. */
export const RH_ROLE = {
  notifyRelay: 'notify-relay', taskSession: 'task-session', antigravityAcpLogin: 'antigravity-acp-login',
} as const;
/** Terminals that carry this pair send blocked and done notices through the relay. */
export const RH_NOTIFY_LABELS: HcLabels = { [RH_LABEL.notify]: 'on' };
export const RH_NOTIFY_RELAY = { name: 'rh-notify-relay', labels: { [RH_LABEL.role]: RH_ROLE.notifyRelay } } as const;
/** The terminals of the attention watcher (#1509) carry this pair, with the repository and parent labels of their board. */
export const RH_ATTENTION_SERVICE_LABELS: HcLabels = { [RH_LABEL.service]: 'attention' };
/** The terminal of the repository advisor timer (#3762) carries this pair, with the repository label. */
export const RH_ADVISOR_TIMER_SERVICE_LABELS: HcLabels = { [RH_LABEL.service]: 'advisor-timer' };

const NOTIFY_SECRET_KEY_SET: ReadonlySet<string> = new Set(NOTIFY_SECRET_KEYS);
const RH_PREFIX = 'repo-harness.';
const RH_KEYS: ReadonlySet<string> = new Set(Object.values(RH_LABEL));
const RH_ROLES: ReadonlySet<string> = new Set(Object.values(RH_ROLE));
const RH_SERVICES: ReadonlySet<string> = new Set(['attention', 'advisor-timer']);
const LABEL_KEY = /^[a-z][a-z0-9._-]{0,63}$/;
const LABEL_VALUE = /^[\x21-\x7e][\x20-\x7e]{0,255}$/;
/** True when `value` has hc's terminal address shape on this core. */
export function isHcAddress(value: string): boolean {
  return HC_LOCAL_ADDRESS.test(value);
}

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
  const entries = Object.entries(labels);
  const invalid = (detail: string) => new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, detail);
  if (!entries.some(([key]) => key.startsWith(RH_PREFIX))) throw invalid('at least one repo-harness label is required');
  for (const [key, value] of entries) {
    if (!LABEL_KEY.test(key) || typeof value !== 'string' || !LABEL_VALUE.test(value)) throw invalid(`invalid label ${JSON.stringify(key)}`);
    if (key.startsWith(RH_PREFIX) && !RH_KEYS.has(key)) throw invalid(`unknown repo-harness label ${JSON.stringify(key)}`);
    if (key === RH_LABEL.role && !RH_ROLES.has(value)) throw invalid(`unknown repo-harness role ${JSON.stringify(value)}`);
    if (key === RH_LABEL.notify && value !== 'on') throw invalid(`${RH_LABEL.notify} must be on`);
    if (key === RH_LABEL.service && !RH_SERVICES.has(value)) throw invalid(`unknown repo-harness service ${JSON.stringify(value)}`);
  }
  return entries.flatMap(([key, value]) => ['--label', `${key}=${value}`]);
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
    env, timeout: timeoutOf(options), killSignal: 'SIGKILL', shell: false, maxBuffer: MAX_OUTPUT_BYTES, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw spawnError(program, result.error);
  return result;
}
function invoke(program: HerdrCoreProgram, args: readonly string[], options: HerdrCoreOptions): Record<string, unknown> {
  const result = run(program, args, options);
  return settle(program, result.status, result.signal, result.stdout.toString('utf8'), result.stderr.toString('utf8'));
}

async function invokeAsync(program: HerdrCoreProgram, args: readonly string[], options: HerdrCoreOptions): Promise<Record<string, unknown>> {
  const env = environment(program, options);
  const timeout = timeoutOf(options);
  if (options.signal?.aborted) throw new DOMException('hc read aborted', 'AbortError');
  const { error, stdout, stderr } = await new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>(resolve => {
    let result: { error: ExecFileException | null; stdout: string; stderr: string };
    const child = execFile(program, [...args], { env, timeout, signal: options.signal, killSignal: 'SIGKILL', shell: false, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' },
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

/** The one hc executor; it stays private so that every exported call keeps the repo-harness scope. */
function hc(subcommand: string, args: readonly string[], options: HerdrCoreOptions): Record<string, unknown> {
  return invoke('hc', [subcommand, '--json', ...args], options);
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

function terminalSummary(value: unknown, isAddress = isHcAddress): HcTerminalSummary {
  if (!isRecord(value) || !isString(value.address) || !isAddress(value.address) || (value.state !== 'live' && value.state !== 'finished')) {
    throw invalidResponse('terminal is missing address or state');
  }
  // `run` and `ls` rows omit the name of an unnamed terminal; `get` reports it as null.
  return { address: value.address, name: optional(value, 'name', orNull(isString), `terminal ${value.address}`) ?? null, state: value.state };
}

function terminal(value: unknown): HcTerminal {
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
  const statusMs = optional(record, 'status_ms', orNull(isMs), where);
  const cwd = optional(record, 'cwd', orNull(isString), where);
  const argv = optional(record, 'argv', orNull(isArgv), where);
  return {
    ...summary, labels: labels as HcLabels, status: status(record.status ?? null, where),
    ...(statusMs === undefined ? {} : { status_ms: statusMs }), ...(cwd === undefined ? {} : { cwd }), turn: record.turn as number,
    ...(argv === undefined ? {} : { argv }),
    pid: optional(record, 'pid', orNull(isPid), where) ?? null,
    foreground: current === null ? null : { pid: current.pid, name: current.name, argv: [...current.argv], cwd: current.cwd },
    reason: optional(record, 'reason', orNull(isString), where) ?? null,
  };
}

function ownedTerminal(value: unknown, isAddress = isHcAddress): HcTerminal {
  const result = decodeTerminal(value, isAddress);
  if (!Object.keys(result.labels).some(key => RH_KEYS.has(key))) {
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

/** `hc get`: one terminal by its `t<n>` address. A terminal without a repo-harness label is refused (`unowned`). */
export function hcGet(terminalAddress: string, options: HerdrCoreOptions = {}): HcTerminal {
  return ownedTerminal(hc('get', ['--', address(terminalAddress)], options));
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

function sendToOwnedTerminal(target: string, text: string, options: HerdrCoreOptions): HcSendResult {
  const result = hc('send', ['--', target, text], options);
  if (!(result.started === null || typeof result.started === 'boolean') || !Number.isSafeInteger(result.turn)) {
    throw invalidResponse('send has an invalid started or turn');
  }
  return { started: result.started, turn: result.turn as number };
}

/** `hc send`: paste text into a repo-harness terminal and press Enter. hc refuses a blocked program (exit 9). */
export function hcSend(terminalAddress: string, text: string, options: HerdrCoreOptions = {}): HcSendResult {
  const target = hcGet(terminalAddress, options).address;
  return sendToOwnedTerminal(target, text, options);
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
  return terminal(hc('kill', ['--', target], options));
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
    return { type: 'snapshot', seq: value.seq as number, terminals: value.terminals.filter(row => !isRemoteTerminal(row)).map(terminal) };
  }
  const params = value.params;
  if (value.method === 'event' && isRecord(params) && isString(params.terminal) && isRemoteHcAddress(params.terminal)) return null;
  if (!isRecord(params) || !Number.isSafeInteger(params.seq)) throw invalidResponse('event line has no params.seq');
  const seq = params.seq as number;
  if (value.method === 'heartbeat') return null;
  if (value.method === 'missed' && Array.isArray(params.terminals)) {
    return { type: 'missed', seq, terminals: params.terminals.filter(row => !isRemoteTerminal(row)).map(terminal) };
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
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk; });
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

/** The argv of `herdr-app do <command> <json>`: the one source for the call below and for a command the console shows to copy. */
export function herdrAppCommand(command: HerdrAppPlacement, args: Readonly<Record<string, unknown>>): readonly ['herdr-app', 'do', HerdrAppPlacement, string] {
  if (command === 'pane.split' && (typeof args.pane !== 'string' || args.pane.trim().length === 0)) {
    throw new HerdrCoreError('herdr-app', 'invalid_address', undefined, undefined, 'pane.split requires an explicit pane id');
  }
  return ['herdr-app', 'do', command, JSON.stringify(args)];
}

/** Failures that stop a `herdr-app do` placement before it sends a request. Any other failure (a timeout, an unreadable answer) may follow a created tab. */
export const HERDR_APP_NOT_SENT: ReadonlySet<HerdrCoreErrorReason> = new Set<HerdrCoreErrorReason>(['missing', 'nested', 'invalid_labels', 'invalid_address']);

/** `herdr-app do <command> <json>`: place a tab or pane in the person's window. Returns the created IDs. */
export function herdrAppDo(command: HerdrAppPlacement, args: Readonly<Record<string, unknown>>, options: HerdrCoreOptions = {}): Record<string, unknown> {
  const [program, ...rest] = herdrAppCommand(command, args);
  return invoke(program, rest, options);
}

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const appInvalid = (detail: string) => new HerdrCoreError('herdr-app', 'invalid_response', undefined, undefined, detail);

function appOptional<T>(record: Readonly<Record<string, unknown>>, key: string, valid: (value: unknown) => value is T, where: string): T | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!valid(value)) throw appInvalid(`${where} has an invalid ${key}`);
  return value;
}

function isHerdrTerminalAddress(value: string): boolean {
  if (isHcAddress(value)) return true;
  return isRemoteHcAddress(value) && value.trim() === value && !value.startsWith('/') && !value.endsWith('/');
}

function herdrAppTerminal(value: unknown, where: string): HerdrAppTerminal {
  if (!isRecord(value)) throw appInvalid(`${where} terminal is not an object`);
  if (!isString(value.terminal) || !isHerdrTerminalAddress(value.terminal)) {
    throw appInvalid(`${where} terminal has an invalid terminal address`);
  }
  if (!isString(value.pane) || value.pane.trim().length === 0) {
    throw appInvalid(`${where} terminal ${value.terminal} has an invalid pane id`);
  }
  const label = `${where} terminal ${value.terminal}`;
  return {
    terminal: value.terminal,
    pane: value.pane,
    name: appOptional(value, 'name', orNull(isString), label) ?? null,
    status: appOptional(value, 'status', orNull(isString), label) ?? null,
    app: appOptional(value, 'app', orNull(isString), label) ?? null,
  };
}

function herdrAppTab(value: unknown, where: string, machine: string | null): HerdrAppTab {
  if (!isRecord(value) || !isString(value.id) || value.id.trim().length === 0) throw appInvalid(`${where} tab is missing id`);
  if (!Array.isArray(value.terminals)) throw appInvalid(`${where} tab ${value.id} has no terminals array`);
  const label = `${where} tab ${value.id}`;
  const name = appOptional(value, 'name', orNull(isString), label) ?? null;
  const active = appOptional(value, 'active', isBoolean, label) ?? false;
  const terminals = value.terminals.map(entry => herdrAppTerminal(entry, label));
  return { id: value.id, name, active, terminals, paneCount: terminals.length, ...(machine === null ? {} : { machine }) };
}

function herdrAppSpace(value: unknown): HerdrAppSpace {
  if (!isRecord(value) || !isString(value.id) || value.id.trim().length === 0) throw appInvalid('space is missing id');
  if (!isString(value.name)) throw appInvalid(`space ${value.id} is missing name`);
  if (!Array.isArray(value.tabs)) throw appInvalid(`space ${value.id} has no tabs array`);
  const label = `space ${value.id}`;
  const folder = appOptional(value, 'folder', orNull(isString), label) ?? null;
  const machine = appOptional(value, 'machine', orNull(isString), label) ?? null;
  const active = appOptional(value, 'active', isBoolean, label) ?? false;
  return {
    id: value.id, name: value.name, folder, machine, active,
    tabs: value.tabs.map(entry => herdrAppTab(entry, label, machine)),
  };
}

/** Read-only `herdr-app ls`: spaces -> tabs -> terminals with pane IDs and per-tab pane counts. */
export function herdrAppList(options: HerdrCoreOptions = {}): HerdrAppListResult {
  const result = invoke('herdr-app', ['ls'], options);
  if (!Array.isArray(result.spaces)) throw appInvalid('ls has no spaces array');
  return { spaces: result.spaces.map(herdrAppSpace) };
}

function gitCommonDirectory(cwd: string, env: NodeJS.ProcessEnv | undefined): string | null {
  try {
    const gitEnv = withoutRepositorySelectingGitEnv(env);
    return resolveGitCommonDirectory(cwd, configuredGitBinary(gitEnv), undefined, gitEnv);
  } catch {
    return null;
  }
}

interface GitCheckout { readonly gitDir: string; readonly root: string }

/** The real git directory and checkout root of `cwd`, or null outside a checkout (a bare repository included). */
function gitCheckout(cwd: string, env: NodeJS.ProcessEnv | undefined): GitCheckout | null {
  try {
    const gitEnv = withoutRepositorySelectingGitEnv(env);
    const lines = gitExecFileSync(['rev-parse', '--absolute-git-dir', '--show-toplevel'], {
      cwd, gitBin: configuredGitBinary(gitEnv), env: gitEnv, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split('\n');
    if (lines.length !== 2 || lines[0] === '' || lines[1] === '') return null;
    return { gitDir: realpathSync(lines[0]!), root: realpathSync(lines[1]!) };
  } catch {
    return null;
  }
}

/** True when `folder` is the primary checkout root: its git directory is the common directory and it is its checkout root. */
function isPrimaryCheckoutRoot(folder: string, commonDir: string, env: NodeJS.ProcessEnv | undefined): boolean {
  const checkout = gitCheckout(folder, env);
  if (checkout === null || checkout.gitDir !== commonDir) return false;
  try { return realpathSync(folder) === checkout.root; } catch { return false; }
}

/**
 * The checkout root that a missing-space error names: the primary checkout root when git can resolve it from the
 * common directory (`<root>/.git`), else the checkout root of `folder`, else `folder`.
 */
function repositoryRootForError(folder: string, commonDir: string, env: NodeJS.ProcessEnv | undefined): string {
  if (basename(commonDir) === '.git') return dirname(commonDir);
  return gitCheckout(folder, env)?.root ?? folder;
}

/**
 * The local Herdr.app space of the repository that holds `folder` (#4067): the one source of the seat space for
 * every placement path. Herdr names a space after its first terminal, not after its folder, so the name and the
 * caller's own space are never read. A space matches when its folder resolves to the same git common directory as
 * `folder`. When several match: the space whose folder is the primary checkout root, then the active space, then
 * the lowest id. Remote spaces never match. No match fails closed with `HerdrSpaceMissingError`.
 */
export function resolveRepositorySpace(folder: string, options: HerdrCoreOptions = {}): HerdrAppSpace {
  const target = gitCommonDirectory(folder, options.env);
  if (target === null) throw new HerdrSpaceMissingError(`No Herdr.app space: ${folder} is not in a git repository.`);
  const matches = herdrAppList(options).spaces
    .filter(space => space.machine === null && space.folder !== null && space.folder.trim() !== '')
    .filter(space => gitCommonDirectory(space.folder!, options.env) === target)
    .map(space => ({ space, primary: isPrimaryCheckoutRoot(space.folder!, target, options.env) }));
  if (matches.length === 0) {
    const root = repositoryRootForError(folder, target, options.env);
    throw new HerdrSpaceMissingError(`No Herdr.app space has its folder in the repository ${root}. Open a Herdr.app space on ${root}, then retry. No seat started.`);
  }
  matches.sort((a, b) => Number(b.primary) - Number(a.primary) || Number(b.space.active) - Number(a.space.active)
    || (a.space.id < b.space.id ? -1 : a.space.id > b.space.id ? 1 : 0));
  return matches[0]!.space;
}

const TAB_SUFFIX = /^(?:[2-9]|[1-9][0-9]+)$/u;

function matchesTabBase(tabName: string | null, base: string): boolean {
  if (tabName === null) return false;
  if (tabName === base) return true;
  return tabName.startsWith(`${base} `) && TAB_SUFFIX.test(tabName.slice(base.length + 1));
}

function nextTabName(tabs: readonly HerdrAppTab[], base: string): string {
  const used = new Set(tabs.map(tab => tab.name).filter((name): name is string => name !== null));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base} ${suffix}`)) suffix += 1;
  return `${base} ${suffix}`;
}

/**
 * Choose explicit-ID `pane.split` (into the rightmost pane of an eligible `< 3` pane tab) or `tab.new` (with `<base>`,
 * `<base> 2`, ... fullness suffix). Never produces an untargeted split or relies on focus.
 */
export function planHerdrPlacement(input: HerdrPlacementPlanInput): HerdrPlacementDecision {
  for (const preferred of input.preferredTerminals ?? []) {
    const tab = input.tabs.find(entry => entry.terminals.some(term => term.terminal === preferred));
    if (tab !== undefined && tab.paneCount < MAX_PANES_PER_TAB && tab.terminals.length > 0) {
      return { action: 'pane.split', pane: tab.terminals[tab.terminals.length - 1]!.pane, tabId: tab.id, tabName: tab.name };
    }
  }
  if (input.baseTabName !== null) {
    const existing = input.tabs.find(entry => matchesTabBase(entry.name, input.baseTabName!) && entry.paneCount < MAX_PANES_PER_TAB && entry.terminals.length > 0);
    if (existing !== undefined) {
      return { action: 'pane.split', pane: existing.terminals[existing.terminals.length - 1]!.pane, tabId: existing.id, tabName: existing.name };
    }
    return { action: 'tab.new', name: nextTabName(input.tabs, input.baseTabName) };
  }
  return { action: 'tab.new', name: null };
}

const PERSISTENT_LOGIN_SHELL_SCRIPT = '"$@"; result=$?; [ ! -t 0 ] || exec "$0" -li; exit "$result"';

/** Keep a foreground shell available after the agent exits, including in a direct Herdr tab split. */
export function seatLoginShell(argv: readonly string[]): [string, ...string[]] {
  const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  return [shell, '-lic', PERSISTENT_LOGIN_SHELL_SCRIPT, shell, ...argv];
}

function hasPersistentLoginShell(argv: readonly string[]): boolean {
  return argv.some((arg, index) => arg === '-lic' && (argv[index + 1] ?? '').includes('exec "$0" -li'));
}

/**
 * Build the `hc run` argv for an existing-tab split: append `'--', task` when supplied and wrap unwrapped argv in the
 * persistent login shell so the agent gets login PATH and leaves an interactive shell in the target cwd on exit.
 */
export function prepareSplitArgv(argv: readonly string[], task?: string): readonly [string, ...string[]] {
  if (argv.length === 0) throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split argv cannot be empty');
  const withTask: [string, ...string[]] = task === undefined ? [argv[0]!, ...argv.slice(1)] : [argv[0]!, ...argv.slice(1), '--', task];
  return hasPersistentLoginShell(argv) ? withTask : seatLoginShell(withTask);
}

/**
 * Merge locally-placed `hc.run` terminals into `tabs` when Herdr.app has not yet reflected an adopted terminal in
 * `herdr-app ls`, so multi-seat loops never exceed `MAX_PANES_PER_TAB`.
 */
export function withPendingTabPlacements(
  tabs: readonly HerdrAppTab[],
  pending: ReadonlyMap<string, ReadonlySet<string>>,
): readonly HerdrAppTab[] {
  if (pending.size === 0) return tabs;
  return tabs.map(tab => {
    const added = pending.get(tab.id);
    if (added === undefined || added.size === 0) return tab;
    const seen = new Set(tab.terminals.map(entry => entry.terminal));
    let extra = 0;
    for (const terminal of added) {
      if (!seen.has(terminal)) extra += 1;
    }
    return extra === 0 ? tab : { ...tab, paneCount: tab.paneCount + extra };
  });
}

/** Record a newly placed `hc.run` terminal so back-to-back placements in one run see it before Herdr.app adopts it. */
export function recordPendingTabPlacement(
  pending: Map<string, Set<string>>,
  placement: HerdrSeatPlacement,
  result: Record<string, unknown> | void,
): void {
  if (placement.command !== 'hc.run' || result === undefined || typeof result.terminal !== 'string') return;
  let terminals = pending.get(placement.tabId);
  if (terminals === undefined) {
    terminals = new Set<string>();
    pending.set(placement.tabId, terminals);
  }
  terminals.add(result.terminal);
}

/**
 * Build the unified seat placement: `hc.run` with `herdr.space` + `herdr.tab` + `--cwd <folder>` when joining an
 * existing `< 3` pane tab (so `hc get --json` reports `terminal.cwd === folder` and the persistent shell starts in
 * `folder`, because `herdr-app do pane.split` takes no directory option), or `herdr-app do tab.new` for a new tab.
 */
export function buildHerdrSeatPlacement(input: HerdrSeatPlacementInput): HerdrSeatPlacement {
  const decision = planHerdrPlacement({
    tabs: input.tabs,
    baseTabName: input.baseTabName,
    preferredTerminals: input.preferredTerminals,
  });
  if (decision.action === 'pane.split') {
    if (input.folder.length === 0 || input.folder.includes('\0')) {
      throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split cwd is empty or contains a NUL byte');
    }
    const targetTab = input.tabs.find(entry => entry.id === decision.tabId);
    return {
      command: 'hc.run',
      space: input.space,
      tabId: decision.tabId,
      pane: decision.pane,
      folder: input.folder,
      machine: targetTab?.machine ?? null,
      argv: prepareSplitArgv(input.argv, input.task),
      tabName: decision.tabName ?? input.baseTabName,
    };
  }
  return {
    command: 'tab.new',
    args: {
      ...(decision.name === null ? {} : { name: decision.name }),
      space: input.space,
      folder: input.folder,
      argv: input.argv,
      ...(input.task === undefined ? {} : { task: input.task }),
      ...(input.focus === undefined ? {} : { focus: input.focus }),
    },
    tabName: decision.name,
  };
}

const HERDR_ID_VALUE = /^[\x21-\x7e]{1,256}$/u;

function validatedLocalHerdrId(id: string, machine: string | null): string {
  const local = machine !== null && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id;
  if (!HERDR_ID_VALUE.test(local)) throw new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, 'invalid herdr.space or herdr.tab label');
  return local;
}

function hcTabRunArgs(placement: Extract<HerdrSeatPlacement, { readonly command: 'hc.run' }>): string[] {
  if (placement.folder.length === 0 || placement.folder.includes('\0')) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split cwd is empty or contains a NUL byte');
  }
  const { machine } = placement;
  if (machine !== null && (!HERDR_ID_VALUE.test(machine) || machine.startsWith('-') || machine.includes('/'))) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, `invalid Herdr machine ${JSON.stringify(machine)}`);
  }
  if (placement.argv.length === 0) {
    throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'split argv cannot be empty');
  }
  const localSpace = validatedLocalHerdrId(placement.space, machine);
  const localTab = validatedLocalHerdrId(placement.tabId, machine);
  return [
    '--bg', '--keep', '--no-parent',
    ...(machine === null ? [] : ['--on', machine]),
    '--cwd', placement.folder,
    '--label', `${HERDR_APP_LABEL.space}=${localSpace}`,
    '--label', `${HERDR_APP_LABEL.tab}=${localTab}`,
    '--', ...placement.argv,
  ];
}

/**
 * Execute one `HerdrSeatPlacement`: `herdr-app do tab.new` for a new tab, or `hc run --bg --keep --no-parent --cwd`
 * labeled with `herdr.space` and `herdr.tab` for Herdr.app adoption into an existing `< 3` pane tab.
 */
export function executeHerdrSeatPlacement(placement: HerdrSeatPlacement, options: HerdrCoreOptions = {}): Record<string, unknown> {
  if (placement.command === 'tab.new') return herdrAppDo('tab.new', placement.args, options);
  const created = hc('run', hcTabRunArgs(placement), options);
  const validAddress = placement.machine === null ? isHcAddress : isHerdrTerminalAddress;
  if (!isString(created.address) || !validAddress(created.address) || (created.state !== 'live' && created.state !== 'finished')) {
    throw invalidResponse('terminal is missing address or state');
  }
  return { space: placement.space, tab: placement.tabId, terminal: created.address };
}

const SHELL_NAMES: ReadonlySet<string> = new Set([
  'zsh', 'bash', 'sh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'powershell', 'cmd', 'cmd.exe',
]);

/** True when hc reports that the foreground process is the terminal's own interactive shell (no foreground job running, #4043). */
function isShellAtPrompt(terminal: HcTerminal): boolean {
  if (terminal.pid === null || terminal.foreground === null) return false;
  if (terminal.foreground.pid !== terminal.pid) return false;
  const base = terminal.foreground.name.replace(/^-+/u, '').split(/[\\/]/u).at(-1)?.toLowerCase() ?? '';
  return SHELL_NAMES.has(base);
}

/** The single seat-terminal mapping for board reads, closeout selection and the observer. */
export function boardSeatTerminals(terminals: readonly (HcTerminal & { readonly agent: string | null })[]): BoardSeatTerminalReadV1[] {
  return terminals.filter(terminal => terminal.labels[RH_LABEL.service] === undefined).map(terminal => ({
    address: terminal.address, name: terminal.name, agent: terminal.agent, state: terminal.state, status: terminal.status?.state ?? null,
    status_kind: terminal.status?.kind ?? null, status_msg: terminal.status?.msg ?? null, status_ms: terminal.status_ms ?? null,
    turn: terminal.turn, cwd: terminal.cwd ?? null, foreground_cwd: terminal.foreground?.cwd ?? null, foreground_is_shell: isShellAtPrompt(terminal),
    where: terminal.labels[HERDR_APP_LABEL.where] ?? null,
    agent_pid: terminal.foreground?.pid ?? terminal.pid,
    labels: { seat: terminal.labels[RH_LABEL.seat], issue: terminal.labels[RH_LABEL.issue], pr: terminal.labels[RH_LABEL.pr], parent: terminal.labels[RH_LABEL.parent] },
  }));
}

/** The seat terminals of one repository (#1780); the board read, the closeout listing and the watcher start share it. */
function readRepositorySeats(repositoryId: string, all: boolean, options: HerdrCoreOptions): ReturnType<BoardHostPortsV1['seatTerminals']> {
  try {
    // A watcher terminal (#1509) carries the repository and parent labels too, but it is a program, not a seat.
    const terminals = boardSeatTerminals(hcList({ [RH_LABEL.repository]: repositoryId }, { ...options, all })
      .map(({ address, agent }) => ({ ...hcGet(address, options), agent })));
    return { status: 'observed', terminals };
  } catch (error) {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` };
    throw error;
  }
}

/**
 * Read-only Herdr observation for the private-repository capacity snapshot (#3976).
 * Reads only machine connection state and live repo-harness worker seat labels/status words;
 * never reads terminal text (`hc read`), `status.msg`, `cwd`, `argv`, or `space.folder`.
 * Returns `null` when `hc` is unavailable.
 */
export function readCapacityHerdrObservation(
  options: HerdrCoreOptions = {},
  allowedMachineAliases: readonly string[] = [],
): CapacityHerdrObservationInput | null {
  let list: Record<string, unknown>;
  try {
    list = hc('ls', [], options);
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
  const spaceNamesById = new Map<string, string>();
  try {
    for (const space of herdrAppList(options).spaces) {
      if (space.machine === null) {
        spaceNamesById.set(`/${space.id}`, space.name);
      } else if (allowedMachines.has(space.machine) && space.id.startsWith(`${space.machine}/`)) {
        spaceNamesById.set(space.id, space.name);
      }
    }
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
  }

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
      detail = ownedTerminal(hc('get', ['--', terminalAddress], options), value => value === terminalAddress);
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
      space_id: spaceId,
      space_name: spaceId === null ? null : (spaceNamesById.get(`${machine ?? ''}/${spaceId}`) ?? null),
      issue: detail.labels[RH_LABEL.issue] ?? null,
      status: detail.status?.state ?? null,
      status_ms: detail.status_ms ?? null,
    });
  }

  return { machines, workers, local_inventory_complete: localInventoryComplete };
}

/** Local `t<n>` address, or remote `<machine>/.../t<n>` with non-empty parts, no whitespace/control bytes, and a valid local tail. */
function isLocalOrRemoteHcAddress(value: string): boolean {
  if (isHcAddress(value)) return true;
  if (!isRemoteHcAddress(value) || /[\x00-\x1f\x7f\s]/u.test(value)) return false;
  const parts = value.split('/');
  return parts.length >= 2 && parts.every(part => part.length > 0) && isHcAddress(parts[parts.length - 1]!);
}

/**
 * Narrow read-only child lookup for `rh board reap` (#3738): lists all terminals with `hc ls --json`, fails closed if
 * any configured machine is not connected, and calls `hc get` only on live rows whose exact `parent` is a candidate.
 * Skips the repo-harness ownership check because a child terminal may carry no repo-harness label, and returns only
 * the candidate parent addresses that have a live child with `die_with_parent: true`.
 */
function readLiveChildParents(candidates: readonly string[], options: HerdrCoreOptions): BoardLiveChildParentsResultV1 {
  try {
    const candidateSet = new Set(candidates.map(address));
    if (candidateSet.size === 0) return { status: 'observed', parents: new Set<string>() };
    const list = hc('ls', [], options);
    if (list.machines !== undefined) {
      if (!Array.isArray(list.machines)) throw invalidResponse('ls has an invalid machines array');
      for (const entry of list.machines) {
        if (!isRecord(entry) || !isString(entry.state)) throw invalidResponse('ls machine entry has an invalid state');
        if (entry.state !== 'connected') return { status: 'unavailable', reason: 'hc_machine_disconnected' };
      }
    }
    if (!Array.isArray(list.terminals)) throw invalidResponse('ls has no terminals array');
    const liveMatches: string[] = [];
    for (const row of list.terminals) {
      if (!isRecord(row) || !isString(row.address) || !isLocalOrRemoteHcAddress(row.address)
        || (row.state !== 'live' && row.state !== 'finished')) {
        throw invalidResponse('ls terminal is missing a valid address or state');
      }
      const parent = row.parent;
      if (parent !== undefined && parent !== null && (!isString(parent) || !isLocalOrRemoteHcAddress(parent))) {
        throw invalidResponse(`ls terminal ${row.address} has an invalid parent`);
      }
      if (row.state === 'live' && isString(parent) && candidateSet.has(parent)) {
        liveMatches.push(row.address);
      }
    }
    const parents = new Set<string>();
    for (const childAddress of liveMatches) {
      const detail = hc('get', ['--', childAddress], options);
      if (!isString(detail.address) || detail.address !== childAddress) {
        throw invalidResponse(`get returned a mismatched address for ${childAddress}`);
      }
      if (detail.state !== 'live' && detail.state !== 'finished') {
        throw invalidResponse(`terminal ${childAddress} has an invalid state`);
      }
      if (detail.parent === undefined || (detail.parent !== null && (!isString(detail.parent) || !isLocalOrRemoteHcAddress(detail.parent)))) {
        throw invalidResponse(`terminal ${childAddress} is missing or has an invalid parent`);
      }
      if (typeof detail.die_with_parent !== 'boolean') {
        throw invalidResponse(`terminal ${childAddress} is missing or has an invalid die_with_parent`);
      }
      if (detail.state === 'live' && detail.die_with_parent && detail.parent !== null && candidateSet.has(detail.parent)) {
        parents.add(detail.parent);
      }
    }
    return { status: 'observed', parents };
  } catch (error) {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` };
    throw error;
  }
}

interface ProcessParent { readonly pid: number; readonly ppid: number }
type WindowsProcessKernel32 = {
  readonly symbols: {
    CreateToolhelp32Snapshot(flags: number, pid: number): bigint;
    Process32FirstW(snapshot: bigint, entry: ReturnType<typeof ptr>): number;
    Process32NextW(snapshot: bigint, entry: ReturnType<typeof ptr>): number;
    CloseHandle(handle: bigint): number;
  };
  close(): void;
};
interface BoardProcessPorts {
  readonly platform?: NodeJS.Platform;
  readonly windowsProcessParents?: () => readonly ProcessParent[] | null;
  readonly windowsStartTime?: (pid: number) => string | null;
  readonly openWindowsKernel32?: () => WindowsProcessKernel32;
  readonly spawnProcess?: (file: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;
}

function openWindowsProcessKernel32(): WindowsProcessKernel32 {
  return dlopen('kernel32.dll', {
    CreateToolhelp32Snapshot: { args: ['u32', 'u32'], returns: 'u64' },
    Process32FirstW: { args: ['u64', 'ptr'], returns: 'i32' },
    Process32NextW: { args: ['u64', 'ptr'], returns: 'i32' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
  }) as unknown as WindowsProcessKernel32;
}

function windowsProcessParents(openKernel32: () => WindowsProcessKernel32 = openWindowsProcessKernel32): ProcessParent[] | null {
  let kernel32: WindowsProcessKernel32;
  try { kernel32 = openKernel32(); } catch { return null; }
  const api = kernel32.symbols;
  try {
    const snapshot = api.CreateToolhelp32Snapshot(0x00000002, 0); // TH32CS_SNAPPROCESS
    if (snapshot === 0xffffffffffffffffn) return null; // INVALID_HANDLE_VALUE
    try {
      // 64-bit PROCESSENTRY32W: dwSize at byte 0, process ID at 8, parent ID at 32.
      const entry = new Uint32Array(568 / 4);
      entry[0] = entry.byteLength;
      const address = ptr(entry);
      if (api.Process32FirstW(snapshot, address) === 0) return null;
      const rows: ProcessParent[] = [];
      do {
        const pid = entry[2]!;
        if (pid !== 0) rows.push({ pid, ppid: entry[8]! });
      } while (api.Process32NextW(snapshot, address) !== 0);
      return rows;
    } finally { api.CloseHandle(snapshot); }
  } finally { kernel32.close(); }
}

/**
 * Windows never clears th32ParentProcessID when a parent exits. Keep an edge
 * only when the parent is live in the snapshot and started no later than the child.
 */
function filterLiveWindowsParents(
  rows: readonly ProcessParent[],
  windowsStartTime?: (pid: number) => string | null,
): ProcessParent[] {
  const livePids = new Set(rows.map(row => row.pid));
  const startTimes = new Map<number, bigint | null | 'unreadable'>();
  const readStartTime = (pid: number): bigint | null | 'unreadable' => {
    const cached = startTimes.get(pid);
    if (cached !== undefined) return cached;
    let result: bigint | null | 'unreadable';
    try {
      const identity = readSessionProcessIdentity(pid, { platform: 'win32', windowsStartTime });
      result = identity === null ? null : (parseWindowsFiletime(identity) ?? 'unreadable');
    } catch {
      result = 'unreadable';
    }
    startTimes.set(pid, result);
    return result;
  };
  const filtered: ProcessParent[] = [];
  for (const row of rows) {
    if (row.ppid < 1 || row.ppid === row.pid || !livePids.has(row.ppid)) continue;
    const parentStart = readStartTime(row.ppid);
    if (typeof parentStart !== 'bigint') continue;
    const childStart = readStartTime(row.pid);
    if (typeof childStart !== 'bigint' || childStart < parentStart) continue;
    filtered.push(row);
  }
  return filtered;
}

function posixProcessParents(options: HerdrCoreOptions, spawnProcess: NonNullable<BoardProcessPorts['spawnProcess']>): ProcessParent[] | null {
  const ps = spawnProcess('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', env: { ...(options.env ?? process.env), LC_ALL: 'C' }, timeout: timeoutOf(options), maxBuffer: MAX_OUTPUT_BYTES });
  if (ps.error !== undefined || ps.status !== 0) return null;
  const rows: ProcessParent[] = [];
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
    if (match !== null) rows.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  return rows;
}

/** The board host port (#1505): the seat terminals of one repository with their parent labels (#1780), the hc version, the live-child check (#3738), and the advisor seat send and read (#1756). */
export function boardHostPorts(options: HerdrCoreOptions = {}, processes: BoardProcessPorts = {}): BoardReapHostPortsV1 {
  const unavailable = (error: unknown) => {
    if (error instanceof HerdrCoreError) return { status: 'unavailable', reason: `hc_${error.reason}` } as const;
    throw error;
  };
  const readSeatTerminals = (repositoryId: string, all: boolean) => readRepositorySeats(repositoryId, all, options);
  return {
    seatTerminals: (repositoryId) => readSeatTerminals(repositoryId, false),
    closeoutTerminals: (repositoryId) => readSeatTerminals(repositoryId, true),
    liveChildParents: (candidates) => readLiveChildParents(candidates, options),
    hcVersion: () => {
      try {
        return { status: 'observed', version: hcVersion(options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    advisorSend: (address, text) => {
      try {
        return { status: 'sent', ...hcSend(address, text, options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    seatRead: (address, lines) => {
      try {
        return { status: 'observed', ...hcRead(address, lines, options) };
      } catch (error) {
        return unavailable(error);
      }
    },
    childProcessCounts: () => {
      const windows = (processes.platform ?? process.platform) === 'win32';
      const rows = windows
        ? (processes.windowsProcessParents ?? (() => windowsProcessParents(processes.openWindowsKernel32)))()
        : posixProcessParents(options, processes.spawnProcess ?? spawnSync);
      if (rows === null) return { status: 'unavailable', reason: windows ? 'windows_process_table_unavailable' : 'ps_unavailable' };
      const active = windows ? filterLiveWindowsParents(rows, processes.windowsStartTime) : rows;
      const counts = new Map<number, number>();
      const childPids = new Map<number, number[]>();
      for (const { pid, ppid } of active) {
        counts.set(ppid, (counts.get(ppid) ?? 0) + 1);
        const list = childPids.get(ppid);
        if (list === undefined) childPids.set(ppid, [pid]);
        else list.push(pid);
      }
      return { status: 'observed', counts, child_pids: childPids };
    },
    closeTerminal: (address) => {
      try {
        // hc rm refuses a live terminal, so a kill that did not finish the program keeps the terminal.
        if (hcGet(address, options).state === 'live' && hcKill(address, options).state !== 'finished') return { status: 'unavailable', reason: 'hc_kill_unfinished' };
        hcRm(address, options);
        return { status: 'closed' };
      } catch (error) {
        return unavailable(error);
      }
    },
  };
}

/** The attention watcher host port (#1509): watcher terminals by the service label, and send and wait on seat terminals. */
export function attentionHostPorts(options: HerdrCoreOptions = {}): AttentionHostPortsV1 {
  const failed = (error: unknown): AttentionHostFailureV1 => {
    if (error instanceof HerdrCoreError) return { status: 'failed', reason: `hc_${error.reason}`, detail: error.message };
    throw error;
  };
  const scoped = (scope: { readonly repository: number; readonly parent: number }): HcLabels =>
    ({ ...RH_ATTENTION_SERVICE_LABELS, [RH_LABEL.repository]: String(scope.repository), [RH_LABEL.parent]: String(scope.parent) });
  const watcher = (terminal: HcTerminal): AttentionWatcherV1 => ({
    address: terminal.address, state: terminal.state,
    repository: terminal.labels[RH_LABEL.repository] ?? null, parent: terminal.labels[RH_LABEL.parent] ?? null,
  });
  return {
    ownTerminal: () => {
      const address = (options.env ?? process.env).HC_TERMINAL_ID;
      if (address === undefined || address === '') return { status: 'failed', reason: 'not_watcher', detail: 'HC_TERMINAL_ID is not set' };
      try {
        const terminal = hcGet(address, options);
        if (terminal.labels[RH_LABEL.service] !== RH_ATTENTION_SERVICE_LABELS[RH_LABEL.service]) {
          return { status: 'failed', reason: 'not_watcher', detail: `terminal ${terminal.address} has no attention service label` };
        }
        return { status: 'observed', ...watcher(terminal) };
      } catch (error) { return failed(error); }
    },
    watchers: (scope) => {
      try {
        const rows = hcList(scope === undefined ? RH_ATTENTION_SERVICE_LABELS : scoped(scope), { ...options, all: true });
        return { status: 'observed', watchers: rows.map(({ address }) => watcher(hcGet(address, options))) };
      } catch (error) { return failed(error); }
    },
    startWatcher: (scope, cwd, argv) => {
      // The live orchestrator seat of the repository is the hc parent: hc types a note about the watcher into it when the watcher exits.
      // Without exactly one live orchestrator terminal the watcher has no parent.
      const seats = readRepositorySeats(String(scope.repository), false, options);
      if (seats.status === 'unavailable') return { status: 'failed', reason: seats.reason, detail: 'hc did not list the seat terminals' };
      const orchestrators = seats.terminals.filter(terminal => terminal.labels.seat === 'orchestrator' && terminal.state === 'live');
      const parent = orchestrators.length === 1 ? orchestrators[0]!.address : undefined;
      try {
        const run = parent === undefined ? { noParent: true } : { parent, outliveParent: true };
        return { status: 'started', address: hcRun({ argv: [...argv], labels: scoped(scope), cwd, ...run, keep: true }, options).address };
      } catch (error) { return failed(error); }
    },
    send: (terminal, text) => {
      try { hcSend(terminal, text, options); return { status: 'sent' }; } catch (error) { return failed(error); }
    },
    state: (terminal) => {
      try {
        const current = hcGet(terminal, options);
        return { status: 'observed', ended: current.state !== 'live', state: current.status?.state ?? null };
      } catch (error) { return failed(error); }
    },
    wait: (terminal, seconds) => {
      try {
        const result = hcWait(terminal, seconds, options);
        // hc reports `ended: true` for a live terminal that stopped working (reason `status`) as well as for an exit;
        // the program ended only when the terminal is no longer live.
        const ended = result.ended && hcGet(terminal, options).state !== 'live';
        return { status: 'observed', ended, reason: result.reason, state: result.status?.state ?? null };
      } catch (error) { return failed(error); }
    },
    seatTerminals: (repositoryId) => readRepositorySeats(repositoryId, false, options),
  };
}

export interface AdvisorTimerHostPortsOptions extends HerdrCoreOptions {
  /** Short timeout applied only to `advisor-timer start` (`timers(repository)` and `startTimer`). */
  readonly startTimeoutMs?: number;
  /** Timeout for `hc send` in `advisor-timer --watch` (defaults to `ADVISOR_TIMER_SEND_TIMEOUT_MS`, > 60 s). */
  readonly sendTimeoutMs?: number;
}

/** The repository advisor timer host port (#3762): advisor-timer terminals by service label, live orchestrators, and hc send. */
export function advisorTimerHostPorts(options: AdvisorTimerHostPortsOptions = {}): AdvisorTimerHostPortsV1 {
  const startOptions: HerdrCoreOptions = options.startTimeoutMs === undefined
    ? options
    : { ...options, timeoutMs: options.startTimeoutMs };
  const sendTimeoutMs = options.sendTimeoutMs ?? ADVISOR_TIMER_SEND_TIMEOUT_MS;
  const failed = (error: unknown): AttentionHostFailureV1 => {
    if (error instanceof HerdrCoreError) return { status: 'failed', reason: `hc_${error.reason}`, detail: error.message };
    throw error;
  };
  const scoped = (repository: number): HcLabels =>
    ({ ...RH_ADVISOR_TIMER_SERVICE_LABELS, [RH_LABEL.repository]: String(repository) });
  const timer = (terminal: HcTerminal): AdvisorTimerTerminalV1 => ({
    address: terminal.address,
    state: terminal.state,
    repository: terminal.labels[RH_LABEL.repository] ?? null,
  });
  return {
    ownTerminal: () => {
      const address = (options.env ?? process.env).HC_TERMINAL_ID;
      if (address === undefined || address === '') return { status: 'failed', reason: 'not_advisor_timer', detail: 'HC_TERMINAL_ID is not set' };
      try {
        const terminal = hcGet(address, options);
        if (terminal.labels[RH_LABEL.service] !== RH_ADVISOR_TIMER_SERVICE_LABELS[RH_LABEL.service]) {
          return { status: 'failed', reason: 'not_advisor_timer', detail: `terminal ${terminal.address} has no advisor-timer service label` };
        }
        return { status: 'observed', ...timer(terminal) };
      } catch (error) { return failed(error); }
    },
    timers: (repository) => {
      const timerOptions = repository === undefined ? options : startOptions;
      try {
        const rows = hcList(repository === undefined ? RH_ADVISOR_TIMER_SERVICE_LABELS : scoped(repository), { ...timerOptions, all: true });
        return { status: 'observed', timers: rows.map(({ address }) => timer(hcGet(address, timerOptions))) };
      } catch (error) { return failed(error); }
    },
    liveOrchestratorRepositories: () => {
      try {
        const rows = hcList({ [RH_LABEL.seat]: 'orchestrator' }, options);
        const repositories = [...new Set(
          rows
            .map(({ address }) => hcGet(address, options))
            .filter(entry => entry.state === 'live' && entry.labels[RH_LABEL.service] === undefined)
            .map(entry => entry.labels[RH_LABEL.repository])
            .filter((value): value is string => value !== undefined),
        )];
        return { status: 'observed', repositories };
      } catch (error) { return failed(error); }
    },
    startTimer: (repository, cwd, argv) => {
      // One live orchestrator is the hc parent (with --outlive-parent so the timer survives resets and notifies on exit).
      const seats = readRepositorySeats(String(repository), false, startOptions);
      if (seats.status === 'unavailable') return { status: 'failed', reason: seats.reason, detail: 'hc did not list the seat terminals' };
      const orchestrators = seats.terminals.filter(terminal => terminal.labels.seat === 'orchestrator' && terminal.state === 'live');
      const parent = orchestrators.length === 1 ? orchestrators[0]!.address : undefined;
      try {
        const run = parent === undefined ? { noParent: true } : { parent, outliveParent: true };
        return { status: 'started', address: hcRun({ argv: [...argv], labels: scoped(repository), cwd, ...run, keep: true }, startOptions).address };
      } catch (error) { return failed(error); }
    },
    send: (terminal, text) => {
      let target: string;
      try {
        target = hcGet(terminal, options).address;
      } catch (error) {
        // hcGet failed or timed out before hc send ran: nothing was sent.
        return failed(error);
      }
      try {
        sendToOwnedTerminal(target, text, { ...options, timeoutMs: sendTimeoutMs });
        return { status: 'sent' };
      } catch (error) {
        if (error instanceof HerdrCoreError && error.reason === 'timeout') {
          return { status: 'unknown', reason: 'hc_send_timeout', detail: error.message };
        }
        return failed(error);
      }
    },
  };
}

