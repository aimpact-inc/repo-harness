import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realPathOrResolved } from '../path-identity';
import { piAgentDir } from '../pi-agent-dir';
import {
  SEAT_SANDBOX_ENV,
  SEAT_SANDBOX_POLICY_ENV,
  SEAT_SANDBOX_SBPL_HEADER,
  SEAT_SANDBOX_SCRUB_ENV_KEYS,
  SeatSandboxError,
  buildBwrapArgv,
  buildLandlockRuleset,
  buildSeatSandboxProfile,
  isSeatSandboxSupportedPlatform,
  renderSeatbeltProfile,
  runtimeHomeProtection,
  seatHostAuthFiles,
  type PiSeatCredentialPaths,
  type SeatLandlockRulesetV1,
  type SeatSandboxEditScope,
  type SeatSandboxHost,
  type SeatSandboxProfileInput,
  type SeatSandboxProfileV1,
} from '../../core/security/seat-sandbox';

export {
  LANDLOCK_FS_ACCESS_FLAGS,
  SEAT_SANDBOX_EDIT_SCOPES,
  SEAT_SANDBOX_ENV,
  SEAT_SANDBOX_HOSTS,
  SEAT_SANDBOX_POLICY_ENV,
  SEAT_SANDBOX_PROTOCOL,
  SEAT_SANDBOX_SBPL_HEADER,
  SEAT_SANDBOX_SCRUB_ENV_KEYS,
  SeatSandboxError,
  buildBwrapArgv,
  buildLandlockRuleset,
  buildSeatSandboxProfile,
  isSeatSandboxSupportedPlatform,
  renderSeatbeltProfile,
  type SeatLandlockRulesetV1,
  type SeatSandboxEditScope,
  type SeatSandboxErrorCode,
  type SeatSandboxHost,
  type SeatSandboxPlatform,
  type SeatSandboxProfileInput,
  type SeatSandboxProfileV1,
} from '../../core/security/seat-sandbox';

const DEFAULT_SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const SEATBELT_POLICY_SUBDIR = 'repo-harness-sandbox-policies';
const SANDBOX_SCRUB_KEY_SET: ReadonlySet<string> = new Set(SEAT_SANDBOX_SCRUB_ENV_KEYS);
const SANDBOX_SCRUB_KEY_UPPER_SET: ReadonlySet<string> = new Set(SEAT_SANDBOX_SCRUB_ENV_KEYS.map(key => key.toUpperCase()));

const DEFAULT_LINUX_MAX_SCAN_ENTRIES = 100_000;
/** Read-only mounts include whole toolchain roots; a `~/.bun` with its install cache holds several 100,000 entries. */
const DEFAULT_LINUX_MAX_READ_ONLY_SCAN_ENTRIES = 1_000_000;
const ENV_CREDENTIAL_PATTERN = /^\.env(?:$|[._-]|rc$)/iu;
const ENV_TEMPLATE_PATTERN = /\.(?:example|sample|template)$/iu;
const JSON_CREDENTIAL_PATTERN = /^(?:auth\.json|.*credentials.*\.json|secrets\.json|token\.json)$/iu;
const SSH_PUB_KEY_PATTERN = /^id_[^/]+\.pub$/u;

export interface ResolveSeatSandboxInput {
  readonly host: SeatSandboxHost;
  readonly editScope: SeatSandboxEditScope;
  readonly homeDir: string;
  readonly tmpDir?: string;
  readonly repoRoot?: string | null;
  readonly managedWorktreeRoot?: string | null;
  readonly extraWritableDirs?: readonly string[];
  readonly extraProtectedWriteDirs?: readonly string[];
  readonly extraReadOnlyPaths?: readonly string[];
  readonly runtimeSocketPaths?: readonly string[];
  readonly repoHarnessHomeDir?: string | null;
  readonly hostConfigDir?: string | null;
  readonly piCredentials?: PiSeatCredentialPaths;
  /** Directory where macOS Seatbelt policies and private Claude temp roots are placed. */
  readonly policyDir?: string;
  readonly platform?: string;
  /**
   * Maximum entries to inspect during Linux credential discovery before failing closed. Workspace roots
   * (default 100,000) and read-only mounts (default 1,000,000) each get the full budget.
   */
  readonly maxScanEntries?: number;
}

export interface PrepareSeatSandboxWrapperInput extends ResolveSeatSandboxInput {
  /** Optional explicit `.sb` filename inside `policyDir` (defaults to content-addressed `seat-<host>-<scope>-<sha256>.sb`). */
  readonly policyFileName?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxExecBin?: string;
  readonly bwrapBin?: string;
  /** When true, validates and computes deterministic paths/argv without creating files or directories. */
  readonly dryRun?: boolean;
}

export interface PrepareSeatSandboxLaunchInput extends PrepareSeatSandboxWrapperInput {
  readonly commandArgv: readonly string[];
}

export type PreparedSeatSandboxWrapper =
  | {
    readonly platform: 'darwin';
    readonly profile: SeatSandboxProfileV1;
    readonly policyPath: string;
    readonly policyText: string;
    readonly env: NodeJS.ProcessEnv;
    readonly sandboxEnv: readonly string[];
    readonly wrapArgv: (commandArgv: readonly string[]) => readonly string[];
  }
  | {
    readonly platform: 'linux';
    readonly profile: SeatSandboxProfileV1;
    readonly landlock: SeatLandlockRulesetV1;
    readonly env: NodeJS.ProcessEnv;
    readonly sandboxEnv: readonly string[];
    readonly wrapArgv: (commandArgv: readonly string[]) => readonly string[];
  };

export type PreparedSeatSandboxLaunch =
  | {
    readonly platform: 'darwin';
    readonly profile: SeatSandboxProfileV1;
    readonly policyPath: string;
    readonly policyText: string;
    readonly argv: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  }
  | {
    readonly platform: 'linux';
    readonly profile: SeatSandboxProfileV1;
    readonly landlock: SeatLandlockRulesetV1;
    readonly argv: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  };

/** Strip notify credentials and `OSC7577_TOKEN` from a child sandbox environment without mutating input. */
export function scrubSandboxEnv(env: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env };
  const windows = platform === 'win32';
  for (const key of Object.keys(child)) {
    if (windows ? SANDBOX_SCRUB_KEY_UPPER_SET.has(key.toUpperCase()) : SANDBOX_SCRUB_KEY_SET.has(key)) {
      delete child[key];
    }
  }
  return child;
}

function isCredentialFileName(name: string): boolean {
  if (ENV_CREDENTIAL_PATTERN.test(name) && !ENV_TEMPLATE_PATTERN.test(name)) return true;
  return JSON_CREDENTIAL_PATTERN.test(name);
}

function isPathInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Canonicalize a POSIX sandbox path via `realpathSync`.
 * Rejects non-absolute paths, symlinks on the target entry when `rejectSymlink`
 * is true (default), and missing targets when `mustExist` is true (default).
 */
export function resolveCanonicalSandboxPath(
  target: string,
  label: string,
  options: { readonly mustExist?: boolean; readonly rejectSymlink?: boolean } = {},
): string {
  const mustExist = options.mustExist ?? true;
  const rejectSymlink = options.rejectSymlink ?? true;
  if (typeof target !== 'string' || target.length === 0 || !isAbsolute(target) || target.includes('\0') || target.includes('\n') || target.includes('\r')) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} must be an absolute path without control characters.`);
  }
  const normalized = resolve(target);
  try {
    const stat = lstatSync(normalized);
    if (rejectSymlink && stat.isSymbolicLink()) {
      throw new SeatSandboxError('seat_sandbox_symlink_rejected', `${label} cannot be a symbolic link: ${normalized}`);
    }
    if (stat.isSocket()) {
      return join(realpathSync(dirname(normalized)), basename(normalized));
    }
    return realpathSync(normalized);
  } catch (error) {
    if (error instanceof SeatSandboxError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || mustExist) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} could not be resolved: ${(error as Error).message}`);
    }
  }

  const tail: string[] = [];
  let cursor = normalized;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} has no existing ancestor directory.`);
    }
    tail.unshift(basename(cursor));
    cursor = parent;
    try {
      const stat = lstatSync(cursor);
      if (rejectSymlink && stat.isSymbolicLink()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `${label} ancestor cannot be a symbolic link: ${cursor}`);
      }
      return join(realpathSync(cursor), ...tail);
    } catch (error) {
      if (error instanceof SeatSandboxError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} ancestor could not be resolved: ${(error as Error).message}`);
      }
    }
  }
}

/** Discover regular non-symlink `id_*.pub` keys inside `~/.ssh` for Linux `bwrap` re-binds. */
export function discoverSshPublicKeys(sshDir: string): readonly string[] {
  let entries;
  try {
    const stat = lstatSync(sshDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    entries = readdirSync(sshDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const keys: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !SSH_PUB_KEY_PATTERN.test(entry.name)) continue;
    keys.push(join(sshDir, entry.name));
  }
  return Object.freeze(keys.sort());
}

/**
 * Full-depth fail-closed Linux credential discovery across mounted roots.
 *
 * Unlike a bounded best-effort scan, this walks all non-`.git` subdirectories at
 * arbitrary depth and throws `seat_sandbox_linux_scan_incomplete` if any
 * directory cannot be read, a directory symlink escapes the scanned workspace
 * roots, or the entry budget (`maxEntries`) is exceeded — never returning a
 * partially masked sandbox. A directory that another process removed during the
 * walk holds nothing to mask, so the walk skips it.
 *
 * A `readOnly` root can be a single file or a symlink that `bwrap` follows. Its
 * escaping directory symlinks are ordinary (linked skills and packages) and grant
 * nothing: the target is hidden under HOME or is a mount with its own scan.
 */
export function discoverLinuxMaskedCredentialFiles(
  roots: readonly string[],
  options: { readonly maxEntries?: number; readonly readOnly?: boolean } = {},
): readonly string[] {
  const readOnly = options.readOnly === true;
  const maxEntries = options.maxEntries ?? (readOnly ? DEFAULT_LINUX_MAX_READ_ONLY_SCAN_ENTRIES : DEFAULT_LINUX_MAX_SCAN_ENTRIES);
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', 'maxEntries must be a positive safe integer.');
  }

  const found = new Set<string>();
  // `bwrap` mounts the content of `real` at `mount`; the two differ only for a symlinked read-only root.
  const scanRoots: { readonly mount: string; readonly real: string }[] = [];
  for (const root of roots) {
    const stat = (readOnly ? statSync : lstatSync)(root, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    const real = realpathSync(root);
    if (readOnly && stat.isFile()) {
      if (isCredentialFileName(basename(root)) || isCredentialFileName(basename(real))) found.add(root);
      continue;
    }
    if (!stat.isDirectory()) {
      throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Scan root is not a regular directory: ${root}`);
    }
    scanRoots.push({ mount: readOnly ? root : real, real });
  }

  let visited = 0;
  const walked = new Set<string>();
  const walk = (dir: string, isRoot = false): void => {
    // Nested roots (`~/.bun` and `~/.bun/bin`) count once against the budget.
    if (walked.has(dir)) return;
    walked.add(dir);
    let entries;
    try {
      const stat = (isRoot && readOnly ? statSync : lstatSync)(dir);
      if (!stat.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Expected regular directory during scan: ${dir}`);
      }
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error instanceof SeatSandboxError) throw error;
      // Another process can remove a directory during the walk: a worktree in the shared `/tmp`, or a package cache.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Failed to scan directory ${dir}: ${(error as Error).message}`);
    }

    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        throw new SeatSandboxError(
          'seat_sandbox_linux_scan_incomplete',
          `Linux credential scan exceeded ${maxEntries} entries under ${scanRoots.map(root => root.mount).join(', ')}; refusing incomplete mask.`,
        );
      }
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(fullPath);
        } catch (error) {
          // The seat runs as the same user, so a link that does not resolve here opens nothing there.
          if (readOnly || (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Could not resolve symlink ${fullPath}: ${(error as Error).message}`);
        }
        let targetStat;
        try {
          targetStat = lstatSync(target);
        } catch (error) {
          throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Could not stat symlink target ${target}: ${(error as Error).message}`);
        }
        if (targetStat.isDirectory()) {
          if (!readOnly && !scanRoots.some(root => isPathInside(target, root.real))) {
            throw new SeatSandboxError(
              'seat_sandbox_linux_scan_incomplete',
              `Directory symlink ${fullPath} escapes scanned roots (${target}); refusing incomplete mask.`,
            );
          }
          continue;
        }
        if (targetStat.isFile() && (isCredentialFileName(entry.name) || isCredentialFileName(basename(target)))) {
          // `bwrap` refuses a symlink as a mount destination, so mask the target wherever it is mounted.
          found.add(target);
          for (const root of scanRoots) {
            if (isPathInside(target, root.real)) found.add(join(root.mount, relative(root.real, target)));
          }
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue;
        walk(fullPath);
      } else if (entry.isFile() && isCredentialFileName(entry.name)) {
        found.add(fullPath);
      }
    }
  };

  for (const root of scanRoots) {
    walk(root.mount, true);
  }
  return Object.freeze([...found].sort());
}

/**
 * Create and validate every writable directory and literal state file beneath
 * `profile.homeDir` (plus any missing `tmpDir`/`extraWritableDirs`) before
 * passing strict `--bind` mounts to Linux `bwrap`. Rejects symlinks on every
 * created/traversed segment so no bind target can escape into another path.
 */
function ensureDirectoryChain(anchor: string, targetDir: string): void {
  if (!isPathInside(targetDir, anchor)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `Writable directory ${targetDir} is outside anchor ${anchor}.`);
  }
  const rel = relative(anchor, targetDir);
  const parts = rel === '' ? [] : rel.split(sep).filter(Boolean);
  let cursor = anchor;
  for (const part of parts) {
    cursor = join(cursor, part);
    const existing = lstatSync(cursor, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Permitted host state path is not a regular directory: ${cursor}`);
      }
      continue;
    }
    try {
      mkdirSync(cursor, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new SeatSandboxError('seat_sandbox_invalid_path', `Failed to create writable directory ${cursor}: ${(error as Error).message}`);
      }
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Permitted host state path is not a regular directory: ${cursor}`);
      }
    }
  }
}

function mailboxDirectoryExists(dir: string): boolean {
  let existing;
  try {
    existing = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new SeatSandboxError('seat_sandbox_invalid_path', `Cannot inspect mailbox directory: ${dir}`);
  }
  if (!existing.isDirectory()) {
    throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Mailbox directory is not a regular directory: ${dir}`);
  }
  return true;
}

function prepareLinuxMailboxDirectory(dir: string): void {
  if (mailboxDirectoryExists(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Mailbox directory is not a regular directory: ${dir}`);
  }
}

export function prepareLinuxWritablePaths(profile: SeatSandboxProfileV1): void {
  for (const dir of profile.requiredWritableDirs) {
    if (!profile.sharedHostTmp && dir === profile.systemTmpDir) continue;
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Required writable root is not a regular directory: ${dir}`);
      }
      continue;
    }
    if (isPathInside(dir, profile.homeDir)) {
      ensureDirectoryChain(profile.homeDir, dir);
    } else if (isPathInside(dir, profile.tmpDir)) {
      ensureDirectoryChain(profile.tmpDir, dir);
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Required writable root is not a regular directory: ${dir}`);
      }
    }
  }

  for (const dir of profile.hostWritableDirs) {
    if (isPathInside(dir, profile.homeDir)) {
      ensureDirectoryChain(profile.homeDir, dir);
    } else if (isPathInside(dir, profile.tmpDir)) {
      ensureDirectoryChain(profile.tmpDir, dir);
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Permitted host state path is not a regular directory: ${dir}`);
      }
    }
  }

  for (const file of profile.writableLiteralFiles) {
    ensureDirectoryChain(profile.homeDir, dirname(file));
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Permitted host state file is not a regular file: ${file}`);
      }
      continue;
    }
    const seed = file.endsWith('.json') ? '{}\n' : '';
    try {
      writeFileSync(file, seed, { flag: 'wx', mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new SeatSandboxError('seat_sandbox_invalid_path', `Failed to initialize writable host state file ${file}: ${(error as Error).message}`);
      }
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Permitted host state file is not a regular file: ${file}`);
      }
    }
  }

  for (const sock of profile.runtimeSocketPaths) {
    const existing = lstatSync(sock, { throwIfNoEntry: false });
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isSocket())) {
      throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Runtime socket path is not a UNIX domain socket: ${sock}`);
    }
  }
}

const REPO_HARNESS_RUNTIME_WRITABLE_SUBDIRS: readonly string[] = [
  'board',
  'quota',
  'seats',
  'lifecycle',
  'review-publish',
  'process-groups',
  'host-test-queue',
  'transactions',
  'operator',
  'gates',
];

const LINUX_HOME_RO_FORBIDDEN_TOP: ReadonlySet<string> = new Set([
  '.ssh',
  'Library',
  '.claude',
  '.codex',
  '.pi',
  '.gemini',
  '.repo-harness',
]);

/**
 * Existing optional third-party/cache directories under `homeDir` that a host may write to if already installed
 * (never created if absent; symlinks ignored).
 */
export function discoverOptionalHostWritableDirs(
  host: SeatSandboxHost,
  homeDir: string,
  platform: string = process.platform,
): readonly string[] {
  const candidates: string[] = [];
  if (host === 'claude' && platform === 'darwin') candidates.push(join(homeDir, 'Library/Caches/claude-cli-nodejs'));
  if (host === 'pi') candidates.push(join(homeDir, '.pi-lens'));
  if (host === 'antigravity') candidates.push(join(homeDir, '.gemini/cache'));
  const found: string[] = [];
  for (const candidate of candidates) {
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory()) {
      found.push(realpathSync(candidate));
    }
  }
  return Object.freeze(found);
}

/**
 * Specific runtime state subdirectories beneath `repoHarnessHome` that seats may write to.
 * Excludes `config.json`, `registered-repos.json`, and `herdr/notify.env`.
 */
export function repoHarnessSandboxWritableDirs(rhHomeDir: string): readonly string[] {
  const canonicalHome = resolveCanonicalSandboxPath(rhHomeDir, 'repoHarnessHomeDir', { mustExist: false });
  return Object.freeze(REPO_HARNESS_RUNTIME_WRITABLE_SUBDIRS.map(sub => join(canonicalHome, sub)));
}

const LINUX_EXEC_HARD_FORBIDDEN_TOP: ReadonlySet<string> = new Set([
  '.ssh',
  'Library',
  '.repo-harness',
]);

/** Home directories that no seat mount may expose, and every host's auth store, each with its real target. */
export function seatCredentialStores(homeDir: string): readonly string[] {
  const stores = [...[...LINUX_EXEC_HARD_FORBIDDEN_TOP].map(top => join(homeDir, top)), ...seatHostAuthFiles(homeDir)];
  return [...new Set(stores.flatMap(store => [store, realPathOrResolved(store)]))];
}

const LINUX_HOST_DOTDIRS: ReadonlySet<string> = new Set([
  '.claude',
  '.codex',
  '.pi',
  '.gemini',
]);

const LINUX_HOST_SAFE_PACKAGE_SUBDIRS: ReadonlySet<string> = new Set([
  'packages',
  'local',
  'versions',
  'bin',
]);

const LINUX_CORE_EXECUTABLES: readonly string[] = [
  'claude',
  'codex',
  'pi',
  'agy',
  'hc',
  'herdr-core',
  'herdr-app',
  'rh',
  'repo-harness',
  'bun',
  'node',
  'npm',
  'npx',
  'gh',
  'git',
];

function safeHomeExecutableMountRoot(targetPath: string, canonicalHome: string): string | null {
  if (!isPathInside(targetPath, canonicalHome) || targetPath === canonicalHome) return null;
  if (isCredentialFileName(basename(targetPath))) return null;
  const parts = relative(canonicalHome, targetPath).split(sep).filter(Boolean);
  if (parts.length === 0) return null;
  const top = parts[0]!;
  if (LINUX_EXEC_HARD_FORBIDDEN_TOP.has(top)) return null;

  if (LINUX_HOST_DOTDIRS.has(top)) {
    if (parts.length >= 3 && LINUX_HOST_SAFE_PACKAGE_SUBDIRS.has(parts[1]!)) {
      return join(canonicalHome, top, parts[1]!);
    }
    const stat = lstatSync(targetPath, { throwIfNoEntry: false });
    return stat !== undefined && !stat.isSymbolicLink() && stat.isFile() ? targetPath : null;
  }

  if (top === '.local') {
    if (parts[1] === 'share') {
      return parts.length >= 4 ? join(canonicalHome, '.local', 'share', parts[2]!) : null;
    }
    return parts.length >= 3 ? join(canonicalHome, '.local', parts[1]!) : null;
  }

  if (top === '.config' || top === '.cache') {
    return parts.length >= 3 ? dirname(targetPath) : null;
  }

  const nmIdx = parts.indexOf('node_modules');
  if (nmIdx > 0) {
    return join(canonicalHome, ...parts.slice(0, nmIdx + 1));
  }
  if (parts.length >= 2) {
    return dirname(targetPath);
  }
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile() ? targetPath : null;
}

function collectExecutableHomeMounts(
  binPath: string,
  canonicalHome: string,
  found: Set<string>,
): void {
  let finalReal: string;
  try {
    finalReal = realpathSync(binPath);
  } catch {
    return;
  }
  const finalStat = lstatSync(finalReal, { throwIfNoEntry: false });
  if (finalStat === undefined || !finalStat.isFile() || isCredentialFileName(basename(finalReal))) return;

  const candidates = new Set<string>([finalReal]);
  let cursor = resolve(binPath);
  for (let hop = 0; hop < 16; hop += 1) {
    candidates.add(cursor);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isSymbolicLink()) break;
    let linkTarget: string;
    try {
      linkTarget = readlinkSync(cursor);
    } catch {
      break;
    }
    cursor = resolve(dirname(cursor), linkTarget);
  }

  for (const candidate of candidates) {
    const mountRoot = safeHomeExecutableMountRoot(candidate, canonicalHome);
    if (mountRoot === null) continue;
    const mountStat = lstatSync(mountRoot, { throwIfNoEntry: false });
    if (mountStat === undefined || mountStat.isSymbolicLink() || (!mountStat.isDirectory() && !mountStat.isFile())) continue;
    const canonicalMount = realpathSync(mountRoot);
    if (!isPathInside(canonicalMount, canonicalHome) || canonicalMount === canonicalHome) continue;
    const relParts = relative(canonicalHome, canonicalMount).split(sep).filter(Boolean);
    if (relParts.length === 0 || LINUX_EXEC_HARD_FORBIDDEN_TOP.has(relParts[0]!)) continue;
    if (LINUX_HOST_DOTDIRS.has(relParts[0]!) && relParts.length === 1) continue;
    found.add(canonicalMount);
  }
}

/**
 * Existing non-symlink directories beneath `homeDir` needed read-only on Linux so `$HOME`-installed binaries
 * (`~/.bun`, `~/.local/bin`, PATH entries under `$HOME`, and symlinked executable targets such as
 * `~/.local/share/claude` or `~/.codex/packages`) remain executable under `bwrap --tmpfs $HOME`.
 */
export function discoverLinuxHomeReadOnlyPaths(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  options?: { readonly executables?: readonly string[] },
): readonly string[] {
  const canonicalHome = resolveCanonicalSandboxPath(homeDir, 'homeDir');
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates = [
    join(canonicalHome, '.bun'),
    join(canonicalHome, '.local/bin'),
    join(canonicalHome, '.local/share/repo-harness-archctx-writer'),
    ...pathDirs,
  ];
  const found = new Set<string>();
  for (const raw of candidates) {
    if (!isAbsolute(raw)) continue;
    const normalized = resolve(raw);
    if (!isPathInside(normalized, canonicalHome) || normalized === canonicalHome) continue;
    const rel = relative(canonicalHome, normalized);
    const top = rel.split(sep)[0] ?? '';
    if (top.length === 0 || LINUX_HOME_RO_FORBIDDEN_TOP.has(top)) continue;
    const stat = lstatSync(normalized, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const canonical = realpathSync(normalized);
    if (isPathInside(canonical, canonicalHome) && canonical !== canonicalHome) {
      found.add(canonical);
    }
  }

  const execInputs = new Set<string>([...LINUX_CORE_EXECUTABLES, ...(options?.executables ?? [])]);
  for (const execSpec of execInputs) {
    if (!execSpec || execSpec.includes('\0') || execSpec.includes('\n') || execSpec.includes('\r')) continue;
    if (isAbsolute(execSpec)) {
      collectExecutableHomeMounts(execSpec, canonicalHome, found);
      continue;
    }
    if (execSpec.includes('/') || execSpec.includes('\\')) continue;
    for (const dir of pathDirs) {
      if (!isAbsolute(dir)) continue;
      const candidate = join(dir, execSpec);
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (stat.isSymbolicLink() || stat.isFile()) {
        collectExecutableHomeMounts(candidate, canonicalHome, found);
        break;
      }
    }
  }
  return Object.freeze([...found].sort());
}

/**
 * Resolve an explicitly configured `HC_SOCKET` UNIX domain socket path for literal `--bind`
 * mounting on Linux so seats keep `hc` connectivity when the socket lives under hidden `$HOME`
 * or isolated `/tmp` without exposing its parent directory.
 */
export function discoverLinuxHerdrSocketPath(homeDir: string, env: NodeJS.ProcessEnv): string | null {
  const raw = env.HC_SOCKET;
  if (!raw || !isAbsolute(raw) || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) return null;
  const canonicalHome = resolveCanonicalSandboxPath(homeDir, 'homeDir');
  const isAllowedPath = (candidate: string): boolean => {
    if (candidate === '/' || candidate === canonicalHome) return false;
    if (isPathInside(candidate, canonicalHome)) {
      const top = relative(canonicalHome, candidate).split(sep)[0] ?? '';
      if (top.length === 0 || LINUX_HOME_RO_FORBIDDEN_TOP.has(top)) return false;
    }
    return true;
  };
  const normalized = resolve(raw);
  if (!isAllowedPath(normalized)) return null;
  const stat = lstatSync(normalized, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isSocket()) return null;
  const canonical = join(realpathSync(dirname(normalized)), basename(normalized));
  return isAllowedPath(canonical) ? canonical : null;
}

/**
 * Resolve the single active GitHub CLI (`gh`) configuration/authentication directory
 * (`GH_CONFIG_DIR` -> `$XDG_CONFIG_HOME/gh` -> `$HOME/.config/gh`) for read-only Linux
 * mounting under `bwrap --tmpfs $HOME`, paralleling macOS Owner Decision A1.
 * Ignores absent, symlinked, root, `$HOME`, or forbidden secret-root paths.
 */
export function discoverLinuxGhConfigReadOnlyPath(homeDir: string, env: NodeJS.ProcessEnv): string | null {
  const canonicalHome = resolveCanonicalSandboxPath(homeDir, 'homeDir');
  const raw = env.GH_CONFIG_DIR && env.GH_CONFIG_DIR.length > 0
    ? env.GH_CONFIG_DIR
    : env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
      ? join(env.XDG_CONFIG_HOME, 'gh')
      : join(canonicalHome, '.config', 'gh');
  if (!isAbsolute(raw) || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) return null;
  const isAllowedPath = (candidate: string): boolean => {
    if (candidate === '/' || candidate === canonicalHome) return false;
    if (isPathInside(candidate, canonicalHome)) {
      const top = relative(canonicalHome, candidate).split(sep)[0] ?? '';
      if (top.length === 0 || LINUX_HOME_RO_FORBIDDEN_TOP.has(top)) return false;
    }
    return true;
  };
  const normalized = resolve(raw);
  if (!isAllowedPath(normalized)) return null;
  const stat = lstatSync(normalized, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  const canonical = realpathSync(normalized);
  return isAllowedPath(canonical) ? canonical : null;
}

const HOST_OWN_DOTDIR: Readonly<Record<SeatSandboxHost, string>> = {
  claude: '.claude',
  codex: '.codex',
  pi: '.pi',
  antigravity: '.gemini',
};

/**
 * Resolve an active host configuration directory override (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 * or `PI_CODING_AGENT_DIR`) relative to `homeDir`, returning `null` when unset or equal to
 * the host's default path and failing closed on root, `$HOME`, or forbidden secret roots.
 */
export function resolveHostConfigDirOverride(
  host: SeatSandboxHost,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const canonicalHome = resolveCanonicalSandboxPath(homeDir, 'homeDir');
  let raw: string | undefined;
  let defaultDir: string;
  if (host === 'pi') {
    if (!env.PI_CODING_AGENT_DIR) return null;
    try {
      raw = piAgentDir(canonicalHome, env);
    } catch (error) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', (error as Error).message);
    }
    defaultDir = join(canonicalHome, '.pi', 'agent');
  } else if (host === 'codex') {
    if (!env.CODEX_HOME) return null;
    raw = env.CODEX_HOME === '~'
      ? canonicalHome
      : env.CODEX_HOME.startsWith('~/')
        ? join(canonicalHome, env.CODEX_HOME.slice(2))
        : env.CODEX_HOME;
    defaultDir = join(canonicalHome, '.codex');
  } else if (host === 'claude') {
    if (!env.CLAUDE_CONFIG_DIR) return null;
    raw = env.CLAUDE_CONFIG_DIR;
    defaultDir = join(canonicalHome, '.claude');
  } else {
    return null;
  }

  if (!isAbsolute(raw) || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${host} config directory override must be an absolute path without control characters.`);
  }
  const normalized = resolve(raw);
  if (normalized === defaultDir) return null;
  if (normalized === '/' || normalized === canonicalHome) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${host} config directory override cannot be '/' or HOME.`);
  }
  if (isPathInside(normalized, canonicalHome)) {
    const top = relative(canonicalHome, normalized).split(sep)[0] ?? '';
    if (top.length === 0 || LINUX_EXEC_HARD_FORBIDDEN_TOP.has(top) || (LINUX_HOST_DOTDIRS.has(top) && top !== HOST_OWN_DOTDIR[host])) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', `${host} config directory override targets forbidden home path: ${normalized}`);
    }
  }
  return normalized;
}

/**
 * Inspect host shared `/tmp` on Linux when an explicit shared worktree root (`orchestrator`)
 * binds it writable: scan matching-repo worktrees fail-closed, mask top-level credential files,
 * and overlay foreign directories (such as `/tmp/other-repo-wt-task`) with `--tmpfs` while
 * skipping unreadable directories owned by other UIDs (e.g. root-owned `systemd-private-*`).
 * An overlay would also hide a read-only mount, so the directory around one is scanned instead.
 */
function inspectLinuxSharedTmp(
  systemTmpDir: string,
  options: {
    readonly repoRoot: string | null;
    readonly mountedPaths: readonly string[];
    readonly readOnlyPaths: readonly string[];
  },
): {
  readonly scanRoots: readonly string[];
  /** Directories that stay visible because a read-only mount lies inside them. */
  readonly readOnlyScanRoots: readonly string[];
  readonly maskedFiles: readonly string[];
  readonly hiddenOverlayDirs: readonly string[];
} {
  let entries;
  try {
    entries = readdirSync(systemTmpDir, { withFileTypes: true });
  } catch (error) {
    throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Failed to scan shared temp root ${systemTmpDir}: ${(error as Error).message}`);
  }

  const repoWorktreePrefixes: string[] = [];
  if (options.repoRoot !== null) {
    const base = basename(options.repoRoot);
    repoWorktreePrefixes.push(`${base}-wt-`);
    const wtIdx = base.indexOf('-wt-');
    if (wtIdx > 0) {
      repoWorktreePrefixes.push(`${base.slice(0, wtIdx)}-wt-`);
    }
  }

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const scanRoots: string[] = [];
  const readOnlyScanRoots: string[] = [];
  const maskedFiles: string[] = [];
  const hiddenOverlayDirs: string[] = [];

  for (const entry of entries) {
    const fullPath = join(systemTmpDir, entry.name);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (stat === undefined) continue;

    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(fullPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Could not resolve symlink ${fullPath}: ${(error as Error).message}`);
      }
      const targetStat = lstatSync(target, { throwIfNoEntry: false });
      if (targetStat !== undefined && targetStat.isFile() && (isCredentialFileName(entry.name) || isCredentialFileName(basename(target)))) {
        maskedFiles.push(fullPath);
      }
      continue;
    }

    if (stat.isFile()) {
      if (isCredentialFileName(entry.name)) {
        maskedFiles.push(fullPath);
      }
      continue;
    }

    if (!stat.isDirectory()) continue;

    if (options.readOnlyPaths.some(mounted => isPathInside(mounted, fullPath))) {
      readOnlyScanRoots.push(fullPath);
      continue;
    }
    if (options.mountedPaths.some(mounted => isPathInside(mounted, fullPath))) {
      continue;
    }
    if (repoWorktreePrefixes.some(prefix => entry.name.startsWith(prefix))) {
      scanRoots.push(fullPath);
      continue;
    }
    if (currentUid !== null && stat.uid !== currentUid) {
      try {
        readdirSync(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') continue;
      }
    }
    hiddenOverlayDirs.push(fullPath);
  }

  return {
    scanRoots: Object.freeze(scanRoots.sort()),
    readOnlyScanRoots: Object.freeze(readOnlyScanRoots.sort()),
    maskedFiles: Object.freeze(maskedFiles.sort()),
    hiddenOverlayDirs: Object.freeze(hiddenOverlayDirs.sort()),
  };
}

/** Canonicalize host paths and construct the validated `SeatSandboxProfileV1`. */
export function resolveSeatSandboxProfile(input: ResolveSeatSandboxInput): SeatSandboxProfileV1 {
  const platform = input.platform ?? process.platform;
  const homeDir = resolveCanonicalSandboxPath(input.homeDir, 'homeDir');
  const tmpDir = resolveCanonicalSandboxPath(input.tmpDir ?? tmpdir(), 'tmpDir');
  const repoRoot = input.repoRoot == null
    ? null
    : resolveCanonicalSandboxPath(input.repoRoot, 'repoRoot');
  const claudeTempDir = platform === 'darwin' && input.host === 'claude' && input.editScope === 'none' && repoRoot !== null
    ? resolveClaudeSeatTempDir(repoRoot, input.policyDir ?? join(tmpDir, SEATBELT_POLICY_SUBDIR))
    : null;
  const managedWorktreeRoot = input.managedWorktreeRoot == null
    ? null
    : resolveCanonicalSandboxPath(input.managedWorktreeRoot, 'managedWorktreeRoot', { mustExist: false });
  const extraWritableDirs = (input.extraWritableDirs ?? []).map((dir, index) =>
    resolveCanonicalSandboxPath(dir, `extraWritableDirs[${index}]`, { mustExist: false }),
  );
  const extraProtectedWriteDirs = (input.extraProtectedWriteDirs ?? []).map((dir, index) =>
    resolveCanonicalSandboxPath(dir, `extraProtectedWriteDirs[${index}]`, { mustExist: false }),
  );
  const extraReadOnlyPaths = (input.extraReadOnlyPaths ?? []).map((dir, index) =>
    resolveCanonicalSandboxPath(dir, `extraReadOnlyPaths[${index}]`, { mustExist: false }),
  );
  const runtimeSocketPaths = (input.runtimeSocketPaths ?? []).map((sock, index) =>
    resolveCanonicalSandboxPath(sock, `runtimeSocketPaths[${index}]`, { mustExist: true, rejectSymlink: true }),
  );
  const repoHarnessHomeDir = input.repoHarnessHomeDir == null
    ? null
    : resolveCanonicalSandboxPath(input.repoHarnessHomeDir, 'repoHarnessHomeDir', { mustExist: false });
  const hostConfigDir = input.hostConfigDir == null
    ? null
    : resolveCanonicalSandboxPath(input.hostConfigDir, 'hostConfigDir', { mustExist: false, rejectSymlink: true });

  let systemTmpDir = '/tmp';
  if (platform === 'linux') {
    try {
      systemTmpDir = realpathSync('/tmp');
    } catch {
      systemTmpDir = '/tmp';
    }
  }
  const profileInput: SeatSandboxProfileInput = {
    host: input.host,
    editScope: input.editScope,
    homeDir,
    tmpDir,
    claudeTempDir,
    systemTmpDir,
    repoRoot,
    managedWorktreeRoot,
    extraWritableDirs,
    extraProtectedWriteDirs,
    extraReadOnlyPaths,
    runtimeSocketPaths,
    repoHarnessHomeDir,
    hostConfigDir,
    piCredentials: input.piCredentials,
  };
  const profile = buildSeatSandboxProfile(profileInput);
  const { inactiveMailbox } = runtimeHomeProtection(profile);
  if (inactiveMailbox !== null) {
    // Validate the root before looking up children. A symlink would redirect both default denials.
    resolveCanonicalSandboxPath(dirname(inactiveMailbox), 'Default runtime home', { mustExist: false });
  }
  const inactiveMailboxMissing = inactiveMailbox !== null && !mailboxDirectoryExists(inactiveMailbox);
  if (platform !== 'linux') return profile;

  const isGitDir = (dir: string): boolean => basename(dir) === '.git';
  const isUnscannableRoot = (dir: string): boolean =>
    dir === tmpDir || dir === '/tmp' || dir === systemTmpDir || isGitDir(dir);
  const rawScanRoots = input.editScope === 'workspace'
    ? [repoRoot, managedWorktreeRoot, ...extraWritableDirs].filter((dir): dir is string => dir !== null)
    : [repoRoot, ...extraWritableDirs].filter((dir): dir is string => dir !== null);
  const scanRoots = [...new Set(rawScanRoots.filter(dir => !isUnscannableRoot(dir)))];
  // The profile owns the list of read-only mounts. A writable bind puts a symlinked config path back as a
  // symlink, so there the content is visible only where the link points.
  const readOnlyRoots = [
    ...profile.hostReadOnlyPaths.map(path =>
      profile.writableDirs.some(dir => isPathInside(path, dir)) ? realPathOrResolved(path) : path),
    ...extraReadOnlyPaths,
  ].filter(path => !isGitDir(path));
  let sharedTmpMaskedFiles: readonly string[] = [];
  let hiddenOverlayDirs: readonly string[] = [];
  if (profile.sharedHostTmp) {
    const mountedPaths = [
      homeDir,
      repoRoot,
      hostConfigDir,
      tmpDir !== systemTmpDir ? tmpDir : null,
      ...extraWritableDirs.filter(dir => dir !== systemTmpDir),
      ...extraReadOnlyPaths,
    ].filter((dir): dir is string => dir !== null);
    const sharedTmp = inspectLinuxSharedTmp(systemTmpDir, {
      repoRoot,
      mountedPaths,
      readOnlyPaths: extraReadOnlyPaths.filter(path =>
        !isPathInside(path, homeDir) && !(tmpDir !== systemTmpDir && isPathInside(path, tmpDir)) && !isGitDir(path)),
    });
    for (const dir of sharedTmp.scanRoots) {
      if (!scanRoots.includes(dir)) scanRoots.push(dir);
    }
    readOnlyRoots.push(...sharedTmp.readOnlyScanRoots);
    sharedTmpMaskedFiles = sharedTmp.maskedFiles;
    hiddenOverlayDirs = sharedTmp.hiddenOverlayDirs;
  }
  const scanned = new Set([
    ...discoverLinuxMaskedCredentialFiles(scanRoots, { maxEntries: input.maxScanEntries }),
    ...discoverLinuxMaskedCredentialFiles(readOnlyRoots, { maxEntries: input.maxScanEntries, readOnly: true }),
    ...sharedTmpMaskedFiles,
  ]);
  for (const notifyEnv of profile.deniedNotifyEnvFiles) {
    if (lstatSync(notifyEnv, { throwIfNoEntry: false }) !== undefined) scanned.add(notifyEnv);
  }

  return buildSeatSandboxProfile({
    ...profileInput,
    ...(inactiveMailboxMissing ? { inactiveMailboxMissing: true } : {}),
    hiddenOverlayDirs,
    discoveredSshPublicKeys: discoverSshPublicKeys(join(homeDir, '.ssh')),
    discoveredMaskedFiles: [...scanned].sort(),
  });
}

function resolveClaudeSeatTempDir(repoRoot: string, policyDir: string): string {
  const base = resolveCanonicalSandboxPath(policyDir, 'policyDir', { mustExist: false });
  // Keep policy previews deterministic and reuse one temp root per checkout.
  const checkoutKey = createHash('sha256').update(repoRoot).digest('hex').slice(0, 24);
  const dir = join(base, 'claude-temp-' + checkoutKey);
  if (isPathInside(dir, repoRoot) || isPathInside(repoRoot, dir)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'Claude seat temp directory must be outside the checkout: ' + dir);
  }
  return dir;
}

function prepareClaudeSeatTempDir(dir: string, dryRun: boolean): void {
  if (!dryRun) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined && dryRun) return;
  if (stat === undefined || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'Claude seat temp directory must be an owned mode-0700 directory: ' + dir);
  }
}

function ensureOwnedPolicyDir(policyDir: string): string {
  const canonicalParent = resolveCanonicalSandboxPath(policyDir, 'policyDir', { mustExist: false, rejectSymlink: true });
  try {
    mkdirSync(canonicalParent, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Failed to create policy directory: ${(error as Error).message}`);
  }
  const stat = lstatSync(canonicalParent);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SeatSandboxError('seat_sandbox_symlink_rejected', `policyDir is not a regular directory: ${canonicalParent}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `policyDir is not owned by the current user: ${canonicalParent}`);
  }
  chmodSync(canonicalParent, 0o700);
  return realpathSync(canonicalParent);
}

function assertExistingPolicyMatches(target: string, expectedContent: string): void {
  const stat = lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Policy path is not a regular file: ${target}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Existing policy file is not owned by the current user: ${target}`);
  }
  if ((stat.mode & 0o777) !== 0o400) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Existing policy file does not have immutable 0400 mode: ${target}`);
  }
  if (readFileSync(target, 'utf8') !== expectedContent) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Policy file already exists with different content (refusing overwrite): ${target}`);
  }
}

/**
 * Write an immutable owner-read-only (`0400`) Seatbelt policy file.
 * Reuses an existing file only if it is a regular non-symlink owned by the
 * current user with exact byte-identical content; never overwrites an earlier
 * launch's policy file.
 */
function writeImmutablePolicyFile(policyDir: string, fileName: string, content: string): string {
  if (!/^[A-Za-z0-9._-]+\.sb$/u.test(fileName)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `policyFileName must match /^[A-Za-z0-9._-]+\\.sb$/: ${fileName}`);
  }
  const dir = ensureOwnedPolicyDir(policyDir);
  const target = join(dir, fileName);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined) {
    assertExistingPolicyMatches(target, content);
    return target;
  }

  const tempPath = join(dir, `.${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`);
  try {
    writeFileSync(tempPath, content, { flag: 'wx', mode: 0o400 });
    chmodSync(tempPath, 0o400);
    try {
      linkSync(tempPath, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        assertExistingPolicyMatches(target, content);
        return target;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof SeatSandboxError) throw error;
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Failed to write immutable Seatbelt policy: ${(error as Error).message}`);
  } finally {
    try { unlinkSync(tempPath); } catch { /* ignore cleanup error */ }
  }
  assertExistingPolicyMatches(target, content);
  return target;
}

function assertValidCommandArgv(commandArgv: readonly string[]): void {
  if (commandArgv.length === 0 || commandArgv.some(arg => typeof arg !== 'string' || arg.includes('\0')) || commandArgv[0]!.length === 0) {
    throw new SeatSandboxError('seat_sandbox_invalid_argv', 'commandArgv must contain a non-empty executable and no NUL bytes.');
  }
}

/**
 * Prepare a fail-closed OS sandbox wrapper (policy + env markers + argv wrapper) for one seat launch.
 *
 * Fails closed with `seat_sandbox_unsupported_platform` on Windows and any non-macOS/Linux platform
 * so the hook stays the active guard there. When `dryRun` is true, validates inputs and computes
 * deterministic paths/argv without creating files or directories.
 */
export function prepareSeatSandboxWrapper(input: PrepareSeatSandboxWrapperInput): PreparedSeatSandboxWrapper {
  const platform = input.platform ?? process.platform;
  if (!isSeatSandboxSupportedPlatform(platform)) {
    throw new SeatSandboxError(
      'seat_sandbox_unsupported_platform',
      `OS seat sandbox requires darwin (Seatbelt) or linux (bwrap/Landlock); ${platform} keeps the hook guard.`,
    );
  }

  const profile = resolveSeatSandboxProfile({ ...input, platform });
  const env = scrubSandboxEnv(input.env ?? process.env, platform);

  if (platform === 'darwin') {
    const policyText = renderSeatbeltProfile(profile);
    const digest = createHash('sha256').update(policyText).digest('hex').slice(0, 16);
    const claudeTempDir = profile.claudeTempDir;
    const policyDir = claudeTempDir === null
      ? input.policyDir ?? join(profile.tmpDir, SEATBELT_POLICY_SUBDIR)
      : dirname(claudeTempDir);
    const policyFileName = input.policyFileName ?? `seat-${profile.host}-${profile.editScope}-${digest}.sb`;
    if (!/^[A-Za-z0-9._-]+\.sb$/u.test(policyFileName)) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', `policyFileName must match /^[A-Za-z0-9._-]+\\.sb$/: ${policyFileName}`);
    }
    const policyPath = input.dryRun === true
      ? join(resolveCanonicalSandboxPath(policyDir, 'policyDir', { mustExist: false, rejectSymlink: true }), policyFileName)
      : writeImmutablePolicyFile(policyDir, policyFileName, policyText);
    const sandboxEnv = [`${SEAT_SANDBOX_ENV}=darwin`, `${SEAT_SANDBOX_POLICY_ENV}=${policyPath}`];
    if (claudeTempDir !== null) {
      prepareClaudeSeatTempDir(claudeTempDir, input.dryRun === true);
    }
    const writableTmpDir = claudeTempDir ?? (profile.writableDirs.includes(profile.tmpDir) ? profile.tmpDir : null);
    if (profile.host === 'claude' && writableTmpDir !== null) {
      // Claude defaults to /tmp on macOS even when the seat has a different TMPDIR.
      const defaultTmpDir = realpathSync('/tmp');
      if (!profile.writableDirs.some(dir => isPathInside(defaultTmpDir, dir))) {
        env.CLAUDE_CODE_TMPDIR = writableTmpDir;
        sandboxEnv.push(`CLAUDE_CODE_TMPDIR=${writableTmpDir}`);
      }
    }
    const sandboxExec = input.sandboxExecBin ?? DEFAULT_SANDBOX_EXEC;
    return {
      platform: 'darwin',
      profile,
      policyPath,
      policyText,
      env,
      sandboxEnv: Object.freeze(sandboxEnv),
      wrapArgv: (commandArgv: readonly string[]) => {
        assertValidCommandArgv(commandArgv);
        return Object.freeze([sandboxExec, '-f', policyPath, ...commandArgv]);
      },
    };
  }

  if (input.dryRun !== true) {
    prepareLinuxMailboxDirectory(profile.mailboxDirectory);
    prepareLinuxWritablePaths(profile);
  }
  const landlock = buildLandlockRuleset(profile);
  return {
    platform: 'linux',
    profile,
    landlock,
    env,
    sandboxEnv: Object.freeze([`${SEAT_SANDBOX_ENV}=linux`]),
    wrapArgv: (commandArgv: readonly string[]) => {
      assertValidCommandArgv(commandArgv);
      return buildBwrapArgv(profile, commandArgv, { bwrapBin: input.bwrapBin });
    },
  };
}

/**
 * Prepare a fail-closed OS sandbox launch for one seat command.
 *
 * Fails closed with `seat_sandbox_unsupported_platform` on Windows and any
 * non-macOS/Linux platform so the hook stays the active guard there.
 */
export function prepareSeatSandboxLaunch(input: PrepareSeatSandboxLaunchInput): PreparedSeatSandboxLaunch {
  assertValidCommandArgv(input.commandArgv);
  const wrapper = prepareSeatSandboxWrapper(input);
  const argv = wrapper.wrapArgv(input.commandArgv);
  if (wrapper.platform === 'darwin') {
    return {
      platform: 'darwin',
      profile: wrapper.profile,
      policyPath: wrapper.policyPath,
      policyText: wrapper.policyText,
      argv,
      env: wrapper.env,
    };
  }
  return {
    platform: 'linux',
    profile: wrapper.profile,
    landlock: wrapper.landlock,
    argv,
    env: wrapper.env,
  };
}
