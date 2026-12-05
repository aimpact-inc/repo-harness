// Background CLI inventory collector (PRD "CLI 清单（G18）"). It runs only on a
// timer in a server process, never on a request path; a GET reads `read()`.
// Every probe is a read-only list command with a fixed argv, no shell and a
// deadline: package-manager listings, `go version -m`, and gh / npm registry
// lookups. Network lookups send only `owner/repo` or a package name and are
// cached in memory for 24 hours. The collector writes no state (reading the
// hook telemetry takes only that log's short rotation lock), never runs an
// uninstall and never reads shell history.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, win32 } from 'node:path';

import {
  CLI_SEED,
  CLI_SYSTEM_DIRS,
  CLI_UNUSED_DAYS,
  githubLookups,
  projectCliInventory,
  unavailableCliInventory,
  type CliGithubFacts,
  type CliInventoryInput,
  type CliInventoryReason,
  type CliInventorySnapshotV1,
  type CliPackageRecord,
  type CliPathExecutable,
  type CliSeedCatalog,
} from '../../core/setup/cli-inventory';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { isRecord } from '../../core/evidence/is-record';
import { publicAgentConfigText } from '../../core/operator/agent-config';
import { readSegmentedLog } from '../segmented-log';
import { startObservationLoop } from '../observation-loop';
import {
  resolveWindowsLaunchTarget,
  resolveWindowsPathCommand,
  windowsPathExtensions,
  type WindowsLaunchTarget,
} from '../process-windows-launcher.mjs';

export const CLI_INVENTORY_INTERVAL_MS = 6 * 3_600_000;
export const CLI_LOOKUP_TTL_MS = 24 * 3_600_000;
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_STDOUT_LIMIT = 32 * 1024 * 1024;
/** Network lookups per cycle; the rest wait for the next cycle. */
const LOOKUP_LIMIT = 40;
const PATH_FILE_LIMIT = 10_000;
const SIZE_ENTRY_LIMIT = 200_000;

/** Stdout of one read-only command, or null when it is missing, fails or times out. */
export type CliProbe = (argv: readonly string[]) => Promise<string | null>;

function probeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env, NO_COLOR: '1', HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1',
    GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', npm_config_update_notifier: 'false',
  };
}

const pathDelimiter = (platform: NodeJS.Platform): string =>
  (platform === process.platform ? delimiter : platform === 'win32' ? ';' : ':');

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== 'win32') return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function splitPathEntries(value: string, platform: NodeJS.Platform): string[] {
  return value.split(pathDelimiter(platform)).filter(entry => entry !== '');
}

function scanPathEntries(value: string, platform: NodeJS.Platform): string[] {
  const entries = splitPathEntries(value, platform);
  return platform === 'win32' ? entries.map(dir => dir.trim().replace(/^"(.*)"$/u, '$1')).filter(Boolean) : entries;
}

const windowsPathKey = (path: string): string => win32.normalize(path).replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
const windowsCommandKey = (name: string): string => name.toLowerCase();

/** The dispatcher can download pnpm and update Corepack state during a listing. */
function isCorepackDispatcher(target: WindowsLaunchTarget | null): boolean {
  return target !== null && target.launchError === null && windowsPathKey(target.entryPath).includes('/node_modules/corepack/dist/');
}

function windowsExtensionOrder(env: NodeJS.ProcessEnv): Map<string, number> {
  const order = new Map<string, number>();
  for (const ext of windowsPathExtensions(env)) {
    const lower = ext.toLowerCase();
    if (!order.has(lower)) order.set(lower, order.size);
  }
  return order;
}

function windowsLauncherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform === 'win32') return env;
  // On POSIX hosts running win32 tests, process-windows-launcher splits PATH on host delimiter and stats exact PATHEXT casing.
  const hostPath = splitPathEntries(envValue(env, 'PATH', 'win32') ?? '', 'win32').join(delimiter);
  const extensions: string[] = [];
  const seen = new Set<string>();
  for (const ext of windowsPathExtensions(env)) {
    for (const variant of [ext, ext.toLowerCase(), ext.toUpperCase()]) {
      if (!seen.has(variant)) {
        seen.add(variant);
        extensions.push(variant);
      }
    }
  }
  return { ...env, PATH: hostPath, PATHEXT: extensions.join(';') };
}

/** An aborted `signal` kills the running probe and makes every later one return null at once. */
export function createCliProbe(env: NodeJS.ProcessEnv, signal?: AbortSignal, platform: NodeJS.Platform = process.platform): CliProbe {
  const childEnv = probeEnv(env);
  const launcherEnv = platform === 'win32' ? windowsLauncherEnv(childEnv) : childEnv;
  return argv => new Promise((settle) => {
    if (signal?.aborted) { settle(null); return; }
    const command = argv[0];
    if (!command) { settle(null); return; }
    let file = command;
    let args = argv.slice(1);
    if (platform === 'win32') {
      const isPath = command.includes('/') || command.includes('\\') || /^[A-Za-z]:/u.test(command);
      const target = isPath
        ? resolveWindowsLaunchTarget(command, { env: launcherEnv, platform, requireDirectLaunch: true })
        : resolveWindowsPathCommand(command, { env: launcherEnv, platform, requireDirectLaunch: true });
      if (target === null || target.launchError !== null || isCorepackDispatcher(target)) { settle(null); return; }
      file = target.command;
      args = [...target.args, ...args];
    }
    execFile(file, args, {
      env: childEnv, timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_STDOUT_LIMIT, windowsHide: true, encoding: 'utf8', signal, killSignal: 'SIGKILL',
    }, (error, stdout) => settle(error ? null : stdout));
  });
}

const json = (text: string | null): unknown => {
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
};
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const strings = (...values: unknown[]): string[] => values.map(str).filter((value): value is string => value !== null);

function readPackageJson(dir: string): Record<string, unknown> {
  try { return record(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))); } catch { return {}; }
}

/** One npm-style package directory: version and repository/homepage URLs from its package.json. */
function nodePackage(source: 'npm' | 'pnpm' | 'bun', name: string, dir: string): CliPackageRecord {
  const pkg = readPackageJson(dir);
  const repository = typeof pkg.repository === 'string' ? pkg.repository : record(pkg.repository).url;
  return { source, dependency: false, name, version: str(pkg.version), roots: [dir], files: [], urls: strings(repository, pkg.homepage), deprecated: false };
}

interface ProbeContext {
  readonly probe: CliProbe;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

/**
 * A manager that is present but whose listing failed or did not parse. The
 * cycle fails, so the collector keeps its last good data as `stale` instead
 * of a `ready` list without that manager's tools.
 */
export class CliListingError extends Error {
  constructor(readonly manager: string) {
    super(`cli_listing_failed: ${manager}`);
    this.name = 'CliListingError';
  }
}

/** True when `name` is an executable file in a PATH directory. A probe that returns null cannot tell "absent" from "failed". */
async function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const dirs = scanPathEntries(envValue(env, 'PATH', platform) ?? '', platform);
  if (platform !== 'win32') {
    for (const dir of dirs) {
      if (!isAbsolute(dir)) continue;
      try {
        const target = await stat(join(dir, name));
        if (target.isFile() && (target.mode & 0o111) !== 0) return true;
      } catch { /* not in this directory */ }
    }
    return false;
  }
  const extOrder = windowsExtensionOrder(env);
  const launch = { env: windowsLauncherEnv(env), platform, requireDirectLaunch: true };
  // A Corepack selection shadows every later copy of the manager on PATH.
  if (isCorepackDispatcher(resolveWindowsPathCommand(name, launch))) return false;
  const lowerName = windowsCommandKey(name);
  const hasExt = extOrder.has(extname(lowerName));
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    let entries: string[];
    try { entries = await readdir(dir); } catch { continue; }
    for (const entry of entries) {
      const lowerEntry = windowsCommandKey(entry);
      const matched = hasExt
        ? lowerEntry === lowerName
        : (() => {
          const ext = extname(lowerEntry);
          return ext !== '' && extOrder.has(ext) && lowerEntry.slice(0, -ext.length) === lowerName;
        })();
      if (!matched) continue;
      const path = join(dir, entry);
      try {
        if (!(await stat(path)).isFile()) continue;
      } catch { continue; }
      // A padded entry can be visible to the scan after the bare lookup skipped it.
      if (!isCorepackDispatcher(resolveWindowsLaunchTarget(path, launch))) return true;
    }
  }
  return false;
}

/** The parsed listing of a present manager; a missing or unparsable one fails the cycle. */
async function listing<T>(context: ProbeContext, manager: string, argv: readonly string[], parse: (text: string) => T | null): Promise<T | null> {
  const text = await context.probe(argv);
  const parsed = text === null ? null : parse(text);
  if (parsed !== null) return parsed;
  if (await onPath(manager, context.env, context.platform)) throw new CliListingError(manager);
  return null;
}
const jsonObject = (text: string): Record<string, unknown> | null => {
  const value = json(text);
  return isRecord(value) ? value : null;
};

/** Formulae and casks. A formula not installed on request is a dependency: it claims its files and is not listed. */
async function brewPackages({ probe }: ProbeContext): Promise<CliPackageRecord[]> {
  const prefix = str(await probe(['brew', '--prefix']));
  if (prefix === null) return [];
  const info = jsonObject(await probe(['brew', 'info', '--json=v2', '--installed']) ?? '');
  if (info === null || !Array.isArray(info.formulae)) throw new CliListingError('brew');
  const formulae = (Array.isArray(info.formulae) ? info.formulae : []).map(record).flatMap((f): CliPackageRecord[] => {
    const installed = (Array.isArray(f.installed) ? f.installed : []).map(record);
    const name = str(f.name);
    if (name === null || installed.length === 0) return [];
    return [{
      source: 'brew', dependency: !installed.some(item => item.installed_on_request === true), name: str(f.full_name) ?? name, version: str(installed.at(-1)?.version), roots: [join(prefix, 'Cellar', name)], files: [],
      urls: strings(f.homepage, record(record(f.urls).stable).url, record(record(f.urls).head).url), deprecated: f.deprecated === true || f.disabled === true,
    }];
  });
  const casks = (Array.isArray(info.casks) ? info.casks : []).map(record).flatMap((c): CliPackageRecord[] => {
    const token = str(c.token);
    if (token === null) return [];
    // A cask binary can live inside an app bundle; its artifact source names that file.
    const files = (Array.isArray(c.artifacts) ? c.artifacts : []).map(record)
      .flatMap(artifact => (Array.isArray(artifact.binary) && typeof artifact.binary[0] === 'string' ? [artifact.binary[0].replace('$APPDIR', '/Applications')] : []));
    return [{
      source: 'brew_cask', dependency: false, name: str(c.full_token) ?? token, version: str(c.installed), roots: [join(prefix, 'Caskroom', token)], files,
      urls: strings(c.homepage, c.url), deprecated: c.deprecated === true || c.disabled === true,
    }];
  });
  return [...formulae, ...casks];
}

async function npmPackages({ probe }: ProbeContext): Promise<CliPackageRecord[]> {
  const root = str(await probe(['npm', 'root', '-g']));
  if (root === null) return [];
  const list = jsonObject(await probe(['npm', 'ls', '-g', '--json', '--depth=0']) ?? '');
  if (list === null) throw new CliListingError('npm');
  return Object.keys(record(list.dependencies)).map(name => nodePackage('npm', name, join(root, name)));
}

async function pnpmPackages(context: ProbeContext): Promise<CliPackageRecord[]> {
  const list = await listing(context, 'pnpm', ['pnpm', 'ls', '-g', '--json', '--depth=0'], text => {
    const value = json(text);
    return Array.isArray(value) ? value : null;
  });
  return (list ?? []).map(record).flatMap(project => Object.entries(record(project.dependencies)).flatMap(([name, dep]) => {
    const path = str(record(dep).path);
    return path === null ? [] : [nodePackage('pnpm', name, path)];
  }));
}

/** Bun keeps its global packages in one directory; no command needed. */
async function bunPackages({ env, home, platform }: ProbeContext): Promise<CliPackageRecord[]> {
  const global = join(envValue(env, 'BUN_INSTALL', platform) || join(home, '.bun'), 'install', 'global');
  return Object.keys(record(readPackageJson(global).dependencies)).map(name => nodePackage('bun', name, join(global, 'node_modules', name)));
}

async function pipxPackages(context: ProbeContext): Promise<CliPackageRecord[]> {
  const venvs = record((await listing(context, 'pipx', ['pipx', 'list', '--json'], jsonObject))?.venvs);
  return Object.entries(venvs).flatMap(([name, venv]): CliPackageRecord[] => {
    const main = record(record(record(venv).metadata).main_package);
    const app = str(record((Array.isArray(main.app_paths) ? main.app_paths : [])[0]).__Path__);
    // <venv>/bin/<app>: the venv directory holds the package.
    return [{ source: 'pipx', dependency: false, name, version: str(main.package_version), roots: app === null ? [] : [dirname(dirname(app))], files: [], urls: [], deprecated: false }];
  });
}

async function uvPackages({ probe }: ProbeContext): Promise<CliPackageRecord[]> {
  const dir = str(await probe(['uv', 'tool', 'dir']));
  if (dir === null) return [];
  const list = await probe(['uv', 'tool', 'list']);
  if (list === null) throw new CliListingError('uv');
  return list.split('\n').flatMap((line): CliPackageRecord[] => {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*) v(\S+)/u.exec(line);
    return match === null ? [] : [{ source: 'uv', dependency: false, name: match[1]!, version: match[2]!, roots: [join(dir, match[1]!)], files: [], urls: [], deprecated: false }];
  });
}

async function cargoPackages(context: ProbeContext): Promise<CliPackageRecord[]> {
  const { env, home, platform } = context;
  const list = await listing(context, 'cargo', ['cargo', 'install', '--list'], text => text);
  if (list === null) return [];
  const bin = join(envValue(env, 'CARGO_HOME', platform) || join(home, '.cargo'), 'bin');
  const records: { name: string; version: string; files: string[] }[] = [];
  for (const line of list.split('\n')) {
    const header = /^([A-Za-z0-9][A-Za-z0-9_-]*) v([^\s:]+)/u.exec(line);
    if (header !== null) records.push({ name: header[1]!, version: header[2]!, files: [] });
    else if (/^\s+\S/u.test(line)) records.at(-1)?.files.push(join(bin, line.trim()));
  }
  return records.map(r => ({ source: 'cargo', dependency: false, name: r.name, version: r.version, roots: [], files: r.files, urls: [], deprecated: false }));
}

async function misePackages(context: ProbeContext): Promise<CliPackageRecord[]> {
  const tools = record(await listing(context, 'mise', ['mise', 'ls', '--installed', '--json'], jsonObject));
  return Object.entries(tools).flatMap(([name, versions]) => (Array.isArray(versions) ? versions : []).map(record).flatMap((item): CliPackageRecord[] => {
    const path = str(item.install_path);
    return path === null ? [] : [{ source: 'mise', dependency: false, name, version: str(item.version), roots: [path], files: [], urls: [], deprecated: false }];
  }));
}

/** `go install` leaves only a binary; `go version -m` reads its module path from the file. */
async function goPackages({ probe, platform }: ProbeContext, executables: readonly CliPathExecutable[]): Promise<CliPackageRecord[]> {
  const [gobin, gopath] = (await probe(['go', 'env', 'GOBIN', 'GOPATH']) ?? '').split('\n').map(line => line.trim());
  const firstGopath = gopath ? splitPathEntries(gopath, platform)[0] : undefined;
  const bin = gobin || (firstGopath ? join(firstGopath, 'bin') : '');
  if (bin === '') return [];
  const sameDir = (a: string, b: string) => (platform === 'win32' ? windowsPathKey(a) === windowsPathKey(b) : a === b);
  const records: CliPackageRecord[] = [];
  for (const file of executables.filter(item => sameDir(dirname(item.path), bin))) {
    const info = await probe(['go', 'version', '-m', file.path]);
    const mod = info === null ? null : /^\s*mod\s+(\S+)\s+(\S+)/mu.exec(info);
    if (mod === null || mod === undefined) continue;
    records.push({ source: 'go', dependency: false, name: mod[1]!, version: mod[2]!, roots: [], files: [file.path], urls: [`https://${mod[1]}`], deprecated: false });
  }
  return records;
}

export interface ScanPathOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/** Executable files on PATH, in PATH order, outside the system directories. */
export async function scanPath(pathValue: string, options: ScanPathOptions = {}): Promise<CliPathExecutable[]> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const extOrder = platform === 'win32' ? windowsExtensionOrder(env) : null;
  const launch = platform === 'win32' ? { env: windowsLauncherEnv({ ...env, PATH: pathValue }), platform, requireDirectLaunch: true } : null;
  const seenDirs = new Set<string>();
  const seenCommands = new Set<string>();
  const out: CliPathExecutable[] = [];
  for (const dir of scanPathEntries(pathValue, platform)) {
    const dirKey = platform === 'win32' ? windowsPathKey(dir) : dir;
    if (!isAbsolute(dir) || seenDirs.has(dirKey) || CLI_SYSTEM_DIRS.includes(dirKey) || dirKey.includes('/node_modules/.bin')) continue;
    seenDirs.add(dirKey);
    let names: string[];
    try { names = await readdir(dir); } catch { continue; }
    if (extOrder !== null) {
      const candidates = names.flatMap((fileName) => {
        const ext = extname(fileName).toLowerCase();
        const rank = ext !== '' ? extOrder.get(ext) : undefined;
        if (rank === undefined) return [];
        const name = fileName.slice(0, -ext.length);
        return [{ fileName, name, key: windowsCommandKey(name), rank }];
      });
      candidates.sort((a, b) => (
        a.key < b.key ? -1 : a.key > b.key ? 1
          : a.rank - b.rank || (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0)
      ));
      for (const { fileName, name, key } of candidates) {
        if (out.length >= PATH_FILE_LIMIT) return out;
        if (seenCommands.has(key)) continue;
        const path = join(dir, fileName);
        try {
          const target = await stat(path);
          if (!target.isFile()) continue;
          const shim = launch !== null && /\.(cmd|bat)$/iu.test(fileName) ? resolveWindowsLaunchTarget(path, launch) : null;
          out.push({ name, path, real_path: shim?.entryPath ?? await realpath(path) });
          seenCommands.add(key);
        } catch { /* dangling link or vanished file */ }
      }
      continue;
    }
    for (const name of names.sort()) {
      if (out.length >= PATH_FILE_LIMIT) return out;
      const path = join(dir, name);
      try {
        const target = await stat(path);
        if (!target.isFile() || (target.mode & 0o111) === 0) continue;
        out.push({ name, path, real_path: await realpath(path) });
      } catch { /* dangling link or vanished file */ }
    }
  }
  return out;
}

/**
 * Newest agent use per command name from hook telemetry `command_names`,
 * inside the unused window, and the time of the oldest such record.
 */
export function readCommandUsage(sources: readonly CliUsageSource[], nowMs: number): { readonly last_used: Map<string, number>; readonly since: number | null } {
  const windowStart = nowMs - CLI_UNUSED_DAYS * 86_400_000;
  const usage = new Map<string, number>();
  let oldest: number | null = null;
  for (const source of sources) {
    let lines: Iterable<string> | null;
    try { lines = readSegmentedLog(join(source.repo_root, source.telemetry_path), source.repo_root); } catch { continue; }
    for (const line of lines ?? []) {
      // Only records that carry names; skip the JSON parse for the rest.
      if (!line.includes('"command_names":["')) continue;
      const r = record(json(line));
      const at = typeof r.started_at === 'string' ? Date.parse(r.started_at) : Number.NaN;
      if (!Number.isFinite(at) || at > nowMs || !Array.isArray(r.command_names)) continue;
      if (oldest === null || at < oldest) oldest = at;
      if (at < windowStart) continue;
      for (const name of r.command_names) if (typeof name === 'string' && at > (usage.get(name) ?? -Infinity)) usage.set(name, at);
    }
  }
  return { last_used: usage, since: oldest };
}

/** Bytes under `root`; null past the entry budget or when unreadable. */
async function directorySize(root: string): Promise<number | null> {
  let bytes = 0;
  let entries = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let names: string[];
    try { names = await readdir(dir); } catch { return null; }
    for (const name of names) {
      if (++entries > SIZE_ENTRY_LIMIT) return null;
      try {
        const item = await lstat(join(dir, name));
        if (item.isDirectory()) stack.push(join(dir, name));
        else bytes += item.size;
      } catch { /* vanished */ }
    }
  }
  return bytes;
}

export interface CliUsageSource {
  readonly repo_root: string;
  /** `HOOK_EVENT_TELEMETRY_PATH`, relative to `repo_root`; the hook layer owns it. */
  readonly telemetry_path: string;
}

/** Lookups and sizes kept across cycles. Memory only. */
export interface CliInventoryCache {
  readonly github: Map<string, { readonly at: number; readonly facts: CliGithubFacts | null }>;
  readonly deprecated: Map<string, { readonly at: number; readonly value: boolean }>;
  readonly sizes: Map<string, { readonly mtime: number; readonly bytes: number | null }>;
}

export function createCliInventoryCache(): CliInventoryCache {
  return { github: new Map(), deprecated: new Map(), sizes: new Map() };
}

export interface CliInventoryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: CliProbe;
  readonly seed?: CliSeedCatalog;
  /**
   * The repositories whose hook telemetry gives agent use, read once per
   * cycle so a registry change applies without a restart. A throw fails the
   * cycle: without a source, no tool is known to be unused.
   */
  readonly usage_sources?: () => readonly CliUsageSource[];
  readonly cache?: CliInventoryCache;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

type LocalInventoryInput = Omit<CliInventoryInput, 'github' | 'registry_deprecated'>;

/** The projector compares exact strings. Match Windows paths by key and keep the selected command spelling. */
function windowsProjectionInput(input: LocalInventoryInput, env: NodeJS.ProcessEnv): LocalInventoryInput {
  const { path_executables: files, home, seed } = input;
  const names = new Map(files.map(file => [windowsCommandKey(file.name), file.name]));
  const extensions = windowsExtensionOrder(env);
  const displayName = (name: string) => {
    const key = windowsCommandKey(name);
    const ext = extname(key);
    return names.get(extensions.has(ext) ? key.slice(0, -ext.length) : key) ?? name;
  };
  const seedPath = (value: string) => {
    const path = value.replaceAll('\\', '/');
    return windowsPathKey(path.startsWith('~/') ? `${home}/${path.slice(2)}` : path);
  };
  const lastUsed = new Map<string, number>();
  for (const [name, at] of input.last_used) {
    const command = displayName(name);
    lastUsed.set(command, Math.max(at, lastUsed.get(command) ?? -Infinity));
  }
  return {
    ...input,
    home: windowsPathKey(home),
    path_executables: files.map(file => ({ ...file, path: windowsPathKey(file.path), real_path: windowsPathKey(file.real_path) })),
    packages: input.packages.map(pkg => ({ ...pkg, roots: pkg.roots.map(windowsPathKey), files: pkg.files.map(windowsPathKey) })),
    sizes: new Map([...input.sizes].map(([path, bytes]) => [windowsPathKey(path), bytes])),
    seed: { ...seed, tools: seed.tools.map(tool => ({
      ...tool,
      commands: tool.commands.map(displayName),
      install_roots: tool.install_roots.map(seedPath),
      install_files: tool.install_files.map(seedPath),
    })) },
    last_used: lastUsed,
  };
}

function windowsDisplayLocation(path: string, home: string): string {
  const relative = win32.relative(home, dirname(path));
  if (!win32.isAbsolute(home) || win32.isAbsolute(relative) || relative === '..' || relative.startsWith('..\\')) return '[private path]';
  return publicAgentConfigText(relative === '' ? '~' : `~/${relative.replaceAll('\\', '/')}`);
}

async function githubFacts(probe: CliProbe, repo: string): Promise<CliGithubFacts | null> {
  const facts = record(json(await probe(['gh', 'api', `repos/${repo}`, '--jq', '{full_name: .full_name, stars: .stargazers_count, archived: .archived}'])));
  // gh output is external: a name that is not `owner/repo` is no fact.
  return typeof facts.full_name === 'string' && GITHUB_REPOSITORY.test(facts.full_name)
    && typeof facts.stars === 'number' && Number.isSafeInteger(facts.stars) && facts.stars >= 0 && typeof facts.archived === 'boolean'
    ? { full_name: facts.full_name, stars: facts.stars, archived: facts.archived }
    : null;
}

/** One collection: local probes, then cached network lookups for what the local facts name. */
export async function collectCliInventory(options: CliInventoryOptions = {}): Promise<CliInventorySnapshotV1> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = (options.now ?? Date.now)();
  const home = envValue(env, 'HOME', platform) || (platform === 'win32' ? envValue(env, 'USERPROFILE', platform) : undefined) || homedir();
  const probe = options.probe ?? createCliProbe(env, undefined, platform);
  const cache = options.cache ?? createCliInventoryCache();
  const context: ProbeContext = { probe, env, home, platform };
  const pathExecutables = await scanPath(envValue(env, 'PATH', platform) ?? '', { env, platform });
  const packages = (await Promise.all([
    brewPackages(context), npmPackages(context), pnpmPackages(context), bunPackages(context), pipxPackages(context),
    uvPackages(context), cargoPackages(context), misePackages(context), goPackages(context, pathExecutables),
  ])).flat();

  const sizes = new Map<string, number>();
  for (const root of new Set(packages.flatMap(item => item.roots.slice(0, 1)))) {
    let mtime: number;
    try { mtime = (await stat(root)).mtimeMs; } catch { continue; }
    const cached = cache.sizes.get(root);
    const bytes = cached !== undefined && cached.mtime === mtime ? cached.bytes : await directorySize(root);
    cache.sizes.set(root, { mtime, bytes });
    if (bytes !== null) sizes.set(root, bytes);
  }

  const usage = readCommandUsage(options.usage_sources?.() ?? [], now);
  const localInput: LocalInventoryInput = {
    collected_at: new Date(now).toISOString(),
    home,
    posix_shell: platform !== 'win32',
    packages,
    path_executables: pathExecutables,
    seed: options.seed ?? CLI_SEED,
    last_used: usage.last_used,
    usage_since: usage.since,
    sizes,
  };
  const input = platform === 'win32' ? windowsProjectionInput(localInput, env) : localInput;
  const local = projectCliInventory({ ...input, github: new Map(), registry_deprecated: new Map() });

  let lookups = 0;
  const fresh = (at: number) => now - at < CLI_LOOKUP_TTL_MS;
  const github = new Map<string, CliGithubFacts | null>();
  for (const repo of githubLookups(local)) {
    const cached = cache.github.get(repo);
    if (cached === undefined || !fresh(cached.at)) {
      if (lookups++ >= LOOKUP_LIMIT) continue;
      cache.github.set(repo, { at: now, facts: await githubFacts(probe, repo) });
    }
    github.set(repo, cache.github.get(repo)!.facts);
  }
  const registryDeprecated = new Map<string, boolean>();
  for (const entry of local.entries) {
    if (entry.package === null || !(entry.source === 'npm' || entry.source === 'pnpm' || entry.source === 'bun')) continue;
    const key = `npm:${entry.package}`;
    const cached = cache.deprecated.get(key);
    if (cached === undefined || !fresh(cached.at)) {
      if (lookups++ >= LOOKUP_LIMIT) continue;
      const message = json(await probe(['npm', 'view', entry.package, 'deprecated', '--json']));
      cache.deprecated.set(key, { at: now, value: typeof message === 'string' && message.trim() !== '' });
    }
    registryDeprecated.set(entry.id, cache.deprecated.get(key)!.value);
  }
  const snapshot = projectCliInventory({ ...input, github, registry_deprecated: registryDeprecated });
  if (platform !== 'win32') return snapshot;
  const paths = new Map(pathExecutables.map(file => [file.name, file.path]));
  return { ...snapshot, entries: snapshot.entries.map(entry => ({
    ...entry,
    location: windowsDisplayLocation(paths.get(entry.commands[0]!)!, home),
  })) };
}

export interface CliInventoryCollectorHandle {
  /** Cache read only; never starts work. */
  readonly read: () => CliInventorySnapshotV1;
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/**
 * Collect at start, then every interval after the previous cycle settles.
 * Keep rule: a failed cycle keeps the last good inventory, marked `stale` with `collection_failed`; with no good
 * inventory it publishes the unavailable one.
 */
export function startCliInventoryCollector(options: CliInventoryOptions & { readonly interval_ms?: number } = {}): CliInventoryCollectorHandle {
  const cache = options.cache ?? createCliInventoryCache();
  const loop = startObservationLoop<CliInventorySnapshotV1, CliInventoryReason>({
    // Closing aborts the probe, so a shutdown does not wait for a cycle of network lookups.
    cycle: async ({ signal }) => {
      const probe = options.probe ?? createCliProbe(options.env ?? process.env, signal, options.platform);
      try { return { state: 'observed', value: await collectCliInventory({ ...options, cache, probe }) }; }
      catch { return { state: 'unavailable', reason: 'collection_failed' }; }
    },
    keep: (previous, reason) => previous.state === 'observed'
      ? { state: 'observed', value: { ...previous.value, status: 'stale', reason }, observed_at: previous.observed_at }
      : { state: 'unavailable', reason },
    failure: 'collection_failed',
    interval_ms: options.interval_ms ?? CLI_INVENTORY_INTERVAL_MS,
  });
  return Object.freeze({
    read: (): CliInventorySnapshotV1 => {
      const state = loop.read();
      return state.state === 'observed' ? state.value : unavailableCliInventory(state.state === 'unavailable' ? state.reason : 'collection_pending');
    },
    settled: loop.settled,
    close: loop.close,
  });
}
