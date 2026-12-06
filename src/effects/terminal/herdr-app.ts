import { realpathSync } from 'fs';
import { basename, dirname } from 'path';
import { isRecord } from '../../core/evidence/is-record';
import { isRemoteHcAddress } from '../../core/terminal/hc-address';
import { configuredGitBinary, resolveGitCommonDirectory } from '../git/common-directory';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { isHcAddress } from './herdr-labels';
import { HerdrCoreError, hcRunForHerdrTab, invokeHerdrApp, type HerdrCoreErrorReason, type HerdrCoreOptions } from './herdr-core';

export const HERDR_SPACE_MISSING_CODE = 'seat_space_missing' as const;

/** No local Herdr.app space has a folder in the repository of the seat folder (#4067). */
export class HerdrSpaceMissingError extends Error {
  readonly code = HERDR_SPACE_MISSING_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'HerdrSpaceMissingError';
  }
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
  const [, ...rest] = herdrAppCommand(command, args);
  return invokeHerdrApp(rest, options);
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const orNull = <T>(valid: (value: unknown) => value is T) => (value: unknown): value is T | null => value === null || valid(value);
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
  const result = invokeHerdrApp(['ls'], options);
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
    }).replace(/\r?\n$/u, '').split('\n');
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
 * The checkout root that a missing-space error names: the checkout root of `folder` when `folder` is in the primary
 * checkout, else the primary checkout root that the common directory names (`<root>/.git`), else the checkout root of
 * `folder`, else `folder`.
 */
function repositoryRootForError(folder: string, commonDir: string, env: NodeJS.ProcessEnv | undefined): string {
  const checkout = gitCheckout(folder, env);
  if (checkout !== null && checkout.gitDir === commonDir) return checkout.root;
  if (basename(commonDir) === '.git') return dirname(commonDir);
  return checkout?.root ?? folder;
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

/**
 * Execute one `HerdrSeatPlacement`: `herdr-app do tab.new` for a new tab, or `hc run --bg --keep --no-parent --cwd`
 * labeled with `herdr.space` and `herdr.tab` for Herdr.app adoption into an existing `< 3` pane tab.
 */
export function executeHerdrSeatPlacement(placement: HerdrSeatPlacement, options: HerdrCoreOptions = {}): Record<string, unknown> {
  if (placement.command === 'tab.new') return herdrAppDo('tab.new', placement.args, options);
  const validAddress = placement.machine === null ? isHcAddress : isHerdrTerminalAddress;
  const address = hcRunForHerdrTab(placement, validAddress, options);
  return { space: placement.space, tab: placement.tabId, terminal: address };
}
