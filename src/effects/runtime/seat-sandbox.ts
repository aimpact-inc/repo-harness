import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { NOTIFY_SECRET_KEYS } from '../../core/decision/notify-secret-keys';
import {
  SeatSandboxError,
  buildBwrapArgv,
  buildLandlockRuleset,
  buildSeatSandboxProfile,
  isSeatSandboxSupportedPlatform,
  renderSeatbeltProfile,
  type SeatLandlockRulesetV1,
  type SeatSandboxEditScope,
  type SeatSandboxHost,
  type SeatSandboxProfileV1,
} from '../../core/security/seat-sandbox';

export {
  LANDLOCK_FS_ACCESS_FLAGS,
  SEAT_SANDBOX_EDIT_SCOPES,
  SEAT_SANDBOX_HOSTS,
  SEAT_SANDBOX_PROTOCOL,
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
const SANDBOX_SCRUB_KEYS: readonly string[] = [...NOTIFY_SECRET_KEYS, 'OSC7577_TOKEN'];
const SANDBOX_SCRUB_KEY_SET: ReadonlySet<string> = new Set(SANDBOX_SCRUB_KEYS);
const SANDBOX_SCRUB_KEY_UPPER_SET: ReadonlySet<string> = new Set(SANDBOX_SCRUB_KEYS.map(key => key.toUpperCase()));

const DEFAULT_LINUX_MAX_SCAN_ENTRIES = 100_000;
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
  readonly platform?: string;
  /** Maximum entries to inspect during Linux credential discovery before failing closed (defaults to 100,000). */
  readonly maxScanEntries?: number;
}

export interface PrepareSeatSandboxLaunchInput extends ResolveSeatSandboxInput {
  readonly commandArgv: readonly string[];
  /** Directory where macOS Seatbelt `.sb` policy files are written (required on `darwin`). */
  readonly policyDir?: string;
  /** Optional explicit `.sb` filename inside `policyDir` (defaults to content-addressed `seat-<host>-<scope>-<sha256>.sb`). */
  readonly policyFileName?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxExecBin?: string;
  readonly bwrapBin?: string;
}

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
 * Full-depth fail-closed Linux credential discovery across mounted workspace roots.
 *
 * Unlike a bounded best-effort scan, this walks all non-`.git` subdirectories at
 * arbitrary depth and throws `seat_sandbox_linux_scan_incomplete` if any
 * directory cannot be read, a directory symlink escapes the scanned roots, or
 * the entry budget (`maxEntries`) is exceeded — never returning a partially
 * masked sandbox.
 */
export function discoverLinuxMaskedCredentialFiles(
  roots: readonly string[],
  options: { readonly maxEntries?: number } = {},
): readonly string[] {
  const maxEntries = options.maxEntries ?? DEFAULT_LINUX_MAX_SCAN_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', 'maxEntries must be a positive safe integer.');
  }

  const found = new Set<string>();
  const canonicalRoots: string[] = [];
  for (const root of roots) {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Scan root is not a regular directory: ${root}`);
    }
    canonicalRoots.push(realpathSync(root));
  }

  let visited = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Expected regular directory during scan: ${dir}`);
      }
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error instanceof SeatSandboxError) throw error;
      throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Failed to scan directory ${dir}: ${(error as Error).message}`);
    }

    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        throw new SeatSandboxError(
          'seat_sandbox_linux_scan_incomplete',
          `Linux credential scan exceeded ${maxEntries} entries under ${canonicalRoots.join(', ')}; refusing incomplete mask.`,
        );
      }
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(fullPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Could not resolve symlink ${fullPath}: ${(error as Error).message}`);
        }
        let targetStat;
        try {
          targetStat = lstatSync(target);
        } catch (error) {
          throw new SeatSandboxError('seat_sandbox_linux_scan_incomplete', `Could not stat symlink target ${target}: ${(error as Error).message}`);
        }
        if (targetStat.isDirectory()) {
          if (!canonicalRoots.some(root => isPathInside(target, root))) {
            throw new SeatSandboxError(
              'seat_sandbox_linux_scan_incomplete',
              `Directory symlink ${fullPath} escapes scanned roots (${target}); refusing incomplete mask.`,
            );
          }
          continue;
        }
        if (isCredentialFileName(entry.name) || isCredentialFileName(basename(target))) {
          found.add(fullPath);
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

  for (const root of canonicalRoots) {
    walk(root);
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

export function prepareLinuxWritablePaths(profile: SeatSandboxProfileV1): void {
  for (const dir of profile.requiredWritableDirs) {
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
    ensureDirectoryChain(profile.homeDir, dir);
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
}

/** Canonicalize host paths and construct the validated `SeatSandboxProfileV1`. */
export function resolveSeatSandboxProfile(input: ResolveSeatSandboxInput): SeatSandboxProfileV1 {
  const platform = input.platform ?? process.platform;
  const homeDir = resolveCanonicalSandboxPath(input.homeDir, 'homeDir');
  const tmpDir = resolveCanonicalSandboxPath(input.tmpDir ?? tmpdir(), 'tmpDir');
  const repoRoot = input.repoRoot == null
    ? null
    : resolveCanonicalSandboxPath(input.repoRoot, 'repoRoot');
  const managedWorktreeRoot = input.managedWorktreeRoot == null
    ? null
    : resolveCanonicalSandboxPath(input.managedWorktreeRoot, 'managedWorktreeRoot', { mustExist: false });
  const extraWritableDirs = (input.extraWritableDirs ?? []).map((dir, index) =>
    resolveCanonicalSandboxPath(dir, `extraWritableDirs[${index}]`, { mustExist: false }),
  );

  let discoveredSshPublicKeys: readonly string[] = [];
  let discoveredMaskedFiles: readonly string[] = [];
  if (platform === 'linux') {
    discoveredSshPublicKeys = discoverSshPublicKeys(join(homeDir, '.ssh'));
    const scanRoots = input.editScope === 'workspace'
      ? [repoRoot, managedWorktreeRoot, ...extraWritableDirs].filter((dir): dir is string => dir !== null)
      : [...extraWritableDirs];
    discoveredMaskedFiles = discoverLinuxMaskedCredentialFiles(scanRoots, { maxEntries: input.maxScanEntries });
  }

  return buildSeatSandboxProfile({
    host: input.host,
    editScope: input.editScope,
    homeDir,
    tmpDir,
    repoRoot,
    managedWorktreeRoot,
    extraWritableDirs,
    discoveredSshPublicKeys,
    discoveredMaskedFiles,
  });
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

/**
 * Prepare a fail-closed OS sandbox launch for one seat command.
 *
 * Fails closed with `seat_sandbox_unsupported_platform` on Windows and any
 * non-macOS/Linux platform so the hook stays the active guard there.
 */
export function prepareSeatSandboxLaunch(input: PrepareSeatSandboxLaunchInput): PreparedSeatSandboxLaunch {
  const platform = input.platform ?? process.platform;
  if (!isSeatSandboxSupportedPlatform(platform)) {
    throw new SeatSandboxError(
      'seat_sandbox_unsupported_platform',
      `OS seat sandbox requires darwin (Seatbelt) or linux (bwrap/Landlock); ${platform} keeps the hook guard.`,
    );
  }
  if (input.commandArgv.length === 0 || input.commandArgv.some(arg => typeof arg !== 'string' || arg.includes('\0')) || input.commandArgv[0]!.length === 0) {
    throw new SeatSandboxError('seat_sandbox_invalid_argv', 'commandArgv must contain a non-empty executable and no NUL bytes.');
  }

  const profile = resolveSeatSandboxProfile({ ...input, platform });
  const env = scrubSandboxEnv(input.env ?? process.env, platform);

  if (platform === 'darwin') {
    const policyText = renderSeatbeltProfile(profile);
    const digest = createHash('sha256').update(policyText).digest('hex').slice(0, 16);
    const policyDir = input.policyDir ?? join(profile.tmpDir, 'repo-harness-sandbox-policies');
    const policyFileName = input.policyFileName ?? `seat-${profile.host}-${profile.editScope}-${digest}.sb`;
    const policyPath = writeImmutablePolicyFile(policyDir, policyFileName, policyText);
    const sandboxExec = input.sandboxExecBin ?? DEFAULT_SANDBOX_EXEC;
    return {
      platform: 'darwin',
      profile,
      policyPath,
      policyText,
      argv: Object.freeze([sandboxExec, '-f', policyPath, ...input.commandArgv]),
      env,
    };
  }

  prepareLinuxWritablePaths(profile);
  return {
    platform: 'linux',
    profile,
    landlock: buildLandlockRuleset(profile),
    argv: buildBwrapArgv(profile, input.commandArgv, { bwrapBin: input.bwrapBin }),
    env,
  };
}
