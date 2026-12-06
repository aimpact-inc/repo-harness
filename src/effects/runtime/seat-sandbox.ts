import {
  chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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

const DISCOVERY_MAX_DEPTH = 3;
const DISCOVERY_MAX_ENTRIES = 2_000;
const DISCOVERY_SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', 'dist', '.next', 'target']);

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
}

export interface PrepareSeatSandboxLaunchInput extends ResolveSeatSandboxInput {
  readonly commandArgv: readonly string[];
  /** Directory where macOS Seatbelt `.sb` policy files are written (required on `darwin`). */
  readonly policyDir?: string;
  /** Filename for the generated `.sb` policy inside `policyDir` (defaults to `seat-<host>.sb`). */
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
 * Bounded shallow scan (depth <= 3, entries <= 2000, no symlink traversal) for
 * existing credential files to mask with `/dev/null` under Linux `bwrap`.
 */
export function discoverLinuxMaskedCredentialFiles(
  roots: readonly string[],
  extraFiles: readonly string[] = [],
): readonly string[] {
  const found = new Set<string>();
  let visited = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > DISCOVERY_MAX_DEPTH || visited >= DISCOVERY_MAX_ENTRIES) return;
    let entries;
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= DISCOVERY_MAX_ENTRIES) return;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (DISCOVERY_SKIP_DIRS.has(entry.name)) continue;
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && isCredentialFileName(entry.name)) {
        found.add(fullPath);
      }
    }
  };

  for (const root of roots) {
    walk(root, 0);
  }
  for (const candidate of extraFiles) {
    try {
      const stat = lstatSync(candidate);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        found.add(realpathSync(candidate));
      }
    } catch {
      // Absent files need no /dev/null bind mask.
    }
  }
  return Object.freeze([...found].sort());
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
    const scanRoots = [repoRoot, managedWorktreeRoot].filter((dir): dir is string => dir !== null);
    discoveredMaskedFiles = discoverLinuxMaskedCredentialFiles(scanRoots);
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

function writePolicyFileAtomically(policyDir: string, fileName: string, content: string): string {
  if (!/^[A-Za-z0-9._-]+\.sb$/u.test(fileName)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `policyFileName must match /^[A-Za-z0-9._-]+\\.sb$/: ${fileName}`);
  }
  const dir = ensureOwnedPolicyDir(policyDir);
  const target = join(dir, fileName);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new SeatSandboxError('seat_sandbox_symlink_rejected', `Policy path is not a regular file: ${target}`);
  }
  const tempPath = join(dir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tempPath, content, { flag: 'wx', mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, target);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* ignore cleanup error */ }
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Failed to write Seatbelt policy: ${(error as Error).message}`);
  }
  const finalStat = lstatSync(target);
  if (finalStat.isSymbolicLink() || !finalStat.isFile() || (finalStat.mode & 0o777) !== 0o600) {
    throw new SeatSandboxError('seat_sandbox_policy_write_failed', `Seatbelt policy file failed final ownership/mode check: ${target}`);
  }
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
    const policyDir = input.policyDir ?? join(profile.tmpDir, 'repo-harness-sandbox-policies');
    const policyFileName = input.policyFileName ?? `seat-${profile.host}-${profile.editScope}.sb`;
    const policyPath = writePolicyFileAtomically(policyDir, policyFileName, policyText);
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

  return {
    platform: 'linux',
    profile,
    landlock: buildLandlockRuleset(profile),
    argv: buildBwrapArgv(profile, input.commandArgv, { bwrapBin: input.bwrapBin }),
    env,
  };
}
