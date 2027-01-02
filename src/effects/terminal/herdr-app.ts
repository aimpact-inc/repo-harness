import { realpathSync } from 'fs';
import { basename, dirname } from 'path';
import { isRecord } from '../../core/evidence/is-record';
import { isRemoteHcAddress } from '../../core/terminal/hc-address';
import { configuredGitBinary, resolveGitCommonDirectory } from '../git/common-directory';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { HERDR_APP_LABEL, RH_LABEL, isHcAddress, type HcLabels } from './herdr-labels';
import {
  HerdrCoreError,
  hcReadLocalLiveTerminals,
  hcRun,
  hcRunForHerdrTab,
  invokeHerdrApp,
  type HcLocalLiveTerminal,
  type HerdrCoreErrorReason,
  type HerdrCoreOptions,
} from './herdr-core';

export const HERDR_SPACE_MISSING_CODE = 'seat_space_missing' as const;
export const HERDR_SPACE_CONFLICT_CODE = 'seat_space_conflict' as const;
export type HerdrSpaceErrorCode = typeof HERDR_SPACE_MISSING_CODE | typeof HERDR_SPACE_CONFLICT_CODE;

/** No clean local Herdr.app space matches the repository of the seat folder (#4067, #4174). */
export class HerdrSpaceMissingError extends Error {
  readonly code: HerdrSpaceErrorCode;
  constructor(message: string, code: HerdrSpaceErrorCode = HERDR_SPACE_MISSING_CODE) {
    super(message);
    this.code = code;
    this.name = 'HerdrSpaceMissingError';
  }
}

/** A candidate local Herdr.app space hosts live labeled seats for another repository (#4174). */
export class HerdrSpaceConflictError extends HerdrSpaceMissingError {
  override readonly code = HERDR_SPACE_CONFLICT_CODE;
  constructor(message: string) {
    super(message, HERDR_SPACE_CONFLICT_CODE);
    this.name = 'HerdrSpaceConflictError';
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

/**
 * The space of this machine's Herdr.app that shows `folder` of another machine, as the id that the other core knows. A
 * terminal there is hidden until its `herdr.space` label names one. Null when no space shows the folder or no app runs.
 */
export function spaceOnMachine(machine: string, folder: string, options: HerdrCoreOptions = {}): string | null {
  let spaces: readonly HerdrAppSpace[];
  try { spaces = herdrAppList(options).spaces; } catch (error) {
    if (error instanceof HerdrCoreError) return null;
    throw error;
  }
  const space = spaces.find(row => row.machine === machine && row.folder === folder);
  return space === undefined ? null : space.id.startsWith(`${machine}/`) ? space.id.slice(machine.length + 1) : space.id;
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

export interface ResolveRepositorySpaceOptions extends HerdrCoreOptions {
  /** Optional GitHub numeric repository ID (`repo-harness.repository`) of the target repository. */
  readonly repositoryId?: string;
}

interface ObservedLiveTerminal {
  readonly address: string;
  readonly repoId: string | null;
  readonly seat: string | null;
  readonly herdrSpace: string | null;
  readonly launchCommonDir: string | null;
  readonly fgCommonDir: string | null;
  readonly hasForegroundCwd: boolean;
  readonly effectiveCommonDir: string | null;
}

interface ConflictingSpace {
  readonly space: HerdrAppSpace;
  readonly foreignSeats: readonly ObservedLiveTerminal[];
}

const nonEmptyString = (value: string | null | undefined): string | null =>
  value !== undefined && value !== null && value.trim() !== '' ? value.trim() : null;

function observeLiveTerminal(
  terminal: HcLocalLiveTerminal,
  commonDirOf: (path: string | null) => string | null,
): ObservedLiveTerminal {
  const repoId = nonEmptyString(terminal.labels[RH_LABEL.repository]);
  const seat = nonEmptyString(terminal.labels[RH_LABEL.seat]);
  const herdrSpace = nonEmptyString(terminal.labels[HERDR_APP_LABEL.space]);
  const fgCwd = terminal.foregroundCwd !== null && terminal.foregroundCwd.trim() !== '' ? terminal.foregroundCwd : null;
  const launchCwd = terminal.cwd !== null && terminal.cwd.trim() !== '' ? terminal.cwd : null;
  const launchCommonDir = commonDirOf(launchCwd);
  const fgCommonDir = commonDirOf(fgCwd);
  // Labeled seats carry their checkout/worktree as launch cwd (a foreground command may briefly visit another repo).
  // Unlabeled user shells often start in $HOME or another repo and `cd` into the target repo, so foreground cwd wins.
  const effectiveCommonDir = repoId !== null
    ? (launchCommonDir ?? fgCommonDir)
    : (fgCwd !== null ? fgCommonDir : launchCommonDir);
  return {
    address: terminal.address,
    repoId,
    seat,
    herdrSpace,
    launchCommonDir,
    fgCommonDir,
    hasForegroundCwd: fgCwd !== null,
    effectiveCommonDir,
  };
}

function formatSpaceConflictDetail(conflict: ConflictingSpace): string {
  const byRepo = new Map<string, ObservedLiveTerminal[]>();
  for (const term of conflict.foreignSeats) {
    const repoId = term.repoId!;
    let list = byRepo.get(repoId);
    if (list === undefined) {
      list = [];
      byRepo.set(repoId, list);
    }
    list.push(term);
  }
  const seatSummary = [...byRepo.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([repoId, terms]) => {
      const list = [...terms]
        .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
        .map(term => (term.seat === null ? term.address : `${term.address}[${term.seat}]`))
        .join(', ');
      return `${RH_LABEL.repository}=${repoId} (${list})`;
    })
    .join(', ');
  const folderLabel = conflict.space.folder === null || conflict.space.folder.trim() === '' ? 'none' : conflict.space.folder;
  return `space ${conflict.space.id} (${JSON.stringify(conflict.space.name)}, folder=${folderLabel}) hosts live seats for ${seatSummary}`;
}

/**
 * The local Herdr.app space of the repository that holds `folder` (#4067, #4174): the one source of the seat space for
 * every placement path. Herdr names a space after its first terminal and freezes `space.folder` at creation time, so
 * the name and the caller's own space are never read and live terminals in local spaces are cross-checked via `hc`.
 * A local space hosting live `repo-harness.repository` seats of another repository is never selected, even when its
 * `space.folder` points to `folder`. Clean local spaces (zero live foreign-checkout panes and zero unverified
 * repository labels) always outrank suspect spaces and rank by live verified target `orchestrator`,
 * then other live verified target seats (a stale `space.folder` alone with only verified target seats stays clean),
 * then clean live target terminals, then clean `space.folder` matching the target git common directory or a stale
 * foreign `space.folder` whose live panes are all unlabeled target-launched terminals; ties break by primary checkout
 * root folder, matching folder, anchored target terminal, active space, then lowest id. Remote spaces never match.
 * No eligible space fails closed with `HerdrSpaceConflictError` on conflicts, else with `HerdrSpaceMissingError`.
 */
export function resolveRepositorySpace(folder: string, options: ResolveRepositorySpaceOptions = {}): HerdrAppSpace {
  if (options.repositoryId !== undefined && options.repositoryId.trim() === '') {
    throw new HerdrCoreError('hc', 'invalid_labels', undefined, undefined, 'repositoryId cannot be empty');
  }
  const explicitRepoId = options.repositoryId === undefined ? null : options.repositoryId.trim();
  const target = gitCommonDirectory(folder, options.env);
  if (target === null) throw new HerdrSpaceMissingError(`No Herdr.app space: ${folder} is not in a git repository.`);

  const commonDirCache = new Map<string, string | null>();
  const commonDirOf = (path: string | null): string | null => {
    if (path === null || path.trim() === '') return null;
    if (commonDirCache.has(path)) return commonDirCache.get(path)!;
    const resolved = gitCommonDirectory(path, options.env);
    commonDirCache.set(path, resolved);
    return resolved;
  };

  const localSpaces = herdrAppList(options).spaces.filter(space => space.machine === null);
  const spaceFolderCommonDirById = new Map<string, string | null>();
  const listedSpaceByAddress = new Map<string, string>();
  for (const space of localSpaces) {
    spaceFolderCommonDirById.set(space.id, commonDirOf(space.folder));
    for (const tab of space.tabs) {
      for (const term of tab.terminals) {
        if (isHcAddress(term.terminal)) listedSpaceByAddress.set(term.terminal, space.id);
      }
    }
  }

  // Only query `hc` when at least one local space holds a pane; fail closed on `hc` errors rather than trusting stale `space.folder`.
  const observedTerminals = listedSpaceByAddress.size === 0
    ? []
    : hcReadLocalLiveTerminals(options).map(terminal => observeLiveTerminal(terminal, commonDirOf));

  const repoIdsAtTarget = new Set<string>();
  const launchCommonDirsByRepoId = new Map<string, Set<string>>();
  const effectiveCommonDirsByRepoId = new Map<string, Set<string>>();
  const terminalsBySpaceId = new Map<string, ObservedLiveTerminal[]>();
  for (const space of localSpaces) terminalsBySpaceId.set(space.id, []);

  const recordRepoCommonDir = (map: Map<string, Set<string>>, repoId: string, commonDir: string): void => {
    let dirs = map.get(repoId);
    if (dirs === undefined) {
      dirs = new Set<string>();
      map.set(repoId, dirs);
    }
    dirs.add(commonDir);
  };

  for (const terminal of observedTerminals) {
    const spaceId = listedSpaceByAddress.get(terminal.address) ?? terminal.herdrSpace;
    const spaceFolderCommonDir = spaceId === null ? null : spaceFolderCommonDirById.get(spaceId) ?? null;
    // Infer repository identity only from labeled terminals with a Git-resolving launch cwd, never foreground visits.
    if (terminal.repoId !== null) {
      if (terminal.launchCommonDir !== null) {
        if (terminal.launchCommonDir === target) repoIdsAtTarget.add(terminal.repoId);
        recordRepoCommonDir(launchCommonDirsByRepoId, terminal.repoId, terminal.launchCommonDir);
        recordRepoCommonDir(effectiveCommonDirsByRepoId, terminal.repoId, terminal.launchCommonDir);
      } else if (terminal.fgCommonDir !== null && spaceFolderCommonDir !== target) {
        // Non-Git-launched labeled shells outside a target-foldered space still prove foreign ownership via foreground cwd.
        recordRepoCommonDir(effectiveCommonDirsByRepoId, terminal.repoId, terminal.fgCommonDir);
      }
    }
    if (spaceId !== null) terminalsBySpaceId.get(spaceId)?.push(terminal);
  }

  // Only infer a repository ID when a single ID is launched at `target` and nowhere in a foreign Git checkout.
  const inferredRepoId = explicitRepoId === null && repoIdsAtTarget.size === 1
    ? (() => {
        const candidate = [...repoIdsAtTarget][0]!;
        const dirs = launchCommonDirsByRepoId.get(candidate);
        return dirs !== undefined && dirs.size === 1 && dirs.has(target) ? candidate : null;
      })()
    : null;
  const targetRepoId = explicitRepoId ?? inferredRepoId;
  const isKnownForeignRepoId = (repoId: string): boolean => {
    if (repoIdsAtTarget.has(repoId)) return false;
    const dirs = effectiveCommonDirsByRepoId.get(repoId);
    if (dirs === undefined) return false;
    for (const dir of dirs) {
      if (dir !== target) return true;
    }
    return false;
  };
  const isForeignLaunch = (term: ObservedLiveTerminal): boolean =>
    term.launchCommonDir !== null && term.launchCommonDir !== target;
  const isForeignEffective = (term: ObservedLiveTerminal): boolean =>
    term.effectiveCommonDir !== null && term.effectiveCommonDir !== target;

  const candidates: Array<{
    readonly space: HerdrAppSpace;
    readonly tier: number;
    readonly primary: boolean;
    readonly folderMatchesTarget: boolean;
    readonly hasAnchoredTargetTerminal: boolean;
  }> = [];
  const conflicts: ConflictingSpace[] = [];

  for (const space of localSpaces) {
    const spaceTerminals = terminalsBySpaceId.get(space.id) ?? [];
    const labeledTerminals = spaceTerminals.filter(term => term.repoId !== null);
    const distinctRepoIds = new Set(labeledTerminals.map(term => term.repoId!));

    const folderCommonDir = spaceFolderCommonDirById.get(space.id) ?? null;
    const folderMatchesTarget = folderCommonDir === target;
    const folderIsForeignRepo = folderCommonDir !== null && folderCommonDir !== target;
    const hasAnchoredTargetTerminal = spaceTerminals.some(term =>
      term.launchCommonDir === target && (term.repoId !== null || !term.hasForegroundCwd || term.fgCommonDir === target));
    // Foreground-only visits count only for unlabeled shells; an uncorroborated labeled seat never proves target ownership.
    const hasTargetVisit = spaceTerminals.some(term =>
      term.repoId === null && term.fgCommonDir === target);
    const hasActiveForeignTerminal = spaceTerminals.some(isForeignEffective);
    const hasLiveForeignCheckout = hasActiveForeignTerminal || spaceTerminals.some(isForeignLaunch);
    // Herdr freezes space.folder at creation, so a foreign folder is stale when every live pane is an unlabeled
    // terminal launched in the target checkout and none is active in another checkout.
    const staleForeignFolder = folderIsForeignRepo
      && spaceTerminals.length > 0
      && labeledTerminals.length === 0
      && !hasLiveForeignCheckout
      && spaceTerminals.every(term => term.launchCommonDir === target);
    const hasForeignCheckoutEvidence = (folderIsForeignRepo && !staleForeignFolder) || hasLiveForeignCheckout;
    const hasCleanTargetTerminal = !hasForeignCheckoutEvidence
      && (hasAnchoredTargetTerminal || hasTargetVisit);

    const isTargetAnchoredNonGitSeat = (term: ObservedLiveTerminal): boolean =>
      term.launchCommonDir === null && term.fgCommonDir === target && folderMatchesTarget;

    const foreignSeats = targetRepoId !== null
      // A resolved foreign launch directory still proves the pane belongs to another checkout or repository.
      ? labeledTerminals.filter(term => term.repoId !== targetRepoId || isForeignLaunch(term))
      : distinctRepoIds.size > 1
        ? labeledTerminals
        : labeledTerminals.filter(term =>
            isForeignLaunch(term)
            || (isKnownForeignRepoId(term.repoId!) && !isTargetAnchoredNonGitSeat(term)));

    // Only seats with a target Git launch directory count as verified target seats so a HOME-launched labeled pane
    // never raises a space's rank or establishes a match outside a target-foldered space.
    const targetSeats = explicitRepoId !== null
      ? labeledTerminals.filter(term => term.repoId === explicitRepoId && term.launchCommonDir === target)
      : distinctRepoIds.size > 1
        ? []
        : labeledTerminals.filter(term => term.launchCommonDir === target);

    if (targetSeats.length === 0 && !hasCleanTargetTerminal && !folderMatchesTarget) continue;

    if (foreignSeats.length > 0) {
      conflicts.push({ space, foreignSeats });
      continue;
    }

    // A non-target-folder space carrying live foreign launch or effective checkout evidence is never eligible, even with verified target seats.
    if (!folderMatchesTarget && hasLiveForeignCheckout) continue;

    // A terminal-only candidate (non-target folder, no verified target seat) cannot host uncorroborated labeled seats.
    if (targetSeats.length === 0 && !folderMatchesTarget && labeledTerminals.length > 0) continue;

    // Clean spaces (zero live foreign checkout panes and zero unverified repository labels) always rank strictly above
    // suspect spaces (tiers <= 0); a stale space.folder alone with only verified target seats stays clean.
    const hasForeignEffectiveLabeledSeat = labeledTerminals.some(isForeignEffective);
    const hasUnverifiedLabeledSeat = targetSeats.length === 0 && labeledTerminals.length > 0;
    const tier = !hasLiveForeignCheckout && !hasUnverifiedLabeledSeat
      ? (targetSeats.some(term => term.seat === 'orchestrator') ? 4
        : targetSeats.length > 0 ? 3
        : hasCleanTargetTerminal && !staleForeignFolder ? 2
        : 1)
      : labeledTerminals.length === 0 ? -2
      : targetSeats.length === 0 && hasForeignEffectiveLabeledSeat ? -3
      : !hasLiveForeignCheckout || targetSeats.length > 0 ? -1
      : -2;
    const primary = folderMatchesTarget && isPrimaryCheckoutRoot(space.folder!, target, options.env);
    candidates.push({ space, tier, primary, folderMatchesTarget, hasAnchoredTargetTerminal });
  }

  if (candidates.length === 0) {
    const root = repositoryRootForError(folder, target, options.env);
    if (conflicts.length > 0) {
      const targetDesc = targetRepoId === null ? root : `${root} (${RH_LABEL.repository}=${targetRepoId})`;
      const details = [...conflicts]
        .sort((a, b) => (a.space.id < b.space.id ? -1 : a.space.id > b.space.id ? 1 : 0))
        .map(formatSpaceConflictDetail)
        .join('; ');
      throw new HerdrSpaceConflictError(
        `Refused conflicting Herdr.app space for repository ${targetDesc}: ${details}. Open a clean Herdr.app space on ${root}, then retry. No seat started.`,
      );
    }
    throw new HerdrSpaceMissingError(`No Herdr.app space has its folder in the repository ${root}. Open a Herdr.app space on ${root}, then retry. No seat started.`);
  }

  candidates.sort((a, b) => b.tier - a.tier
    || Number(b.primary) - Number(a.primary)
    || Number(b.folderMatchesTarget) - Number(a.folderMatchesTarget)
    || Number(b.hasAnchoredTargetTerminal) - Number(a.hasAnchoredTargetTerminal)
    || Number(b.space.active) - Number(a.space.active)
    || (a.space.id < b.space.id ? -1 : a.space.id > b.space.id ? 1 : 0));
  return candidates[0]!.space;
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

/**
 * Start a planned `tab.new` seat in a terminal of this machine's core, without Herdr.app: the start of a seat that
 * another machine asked for. The seat labels itself, as it does in a tab; `labels` only marks the terminal as ours before that.
 */
export function runSeatWithoutApp(placement: HerdrSeatPlacement, labels: HcLabels, options: HerdrCoreOptions = {}): Record<string, unknown> {
  if (placement.command !== 'tab.new') throw new HerdrCoreError('hc', 'invalid_address', undefined, undefined, 'a seat without Herdr.app joins no tab');
  const { argv, task, folder } = placement.args as { readonly argv: readonly string[]; readonly task?: string; readonly folder: string };
  const { address, state } = hcRun({ argv: prepareSplitArgv(argv, task), labels, cwd: folder, noParent: true, keep: true }, options);
  if (state !== 'live') throw new Error('The remote terminal had already ended before launch was confirmed.');
  return { terminal: address };
}
