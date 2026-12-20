/**
 * Single source of truth for OS-level I1/I2 seat sandbox profiles (#4049).
 *
 * Pure core module (zero I/O or cross-capability imports): validates canonical
 * POSIX inputs and projects them into macOS Seatbelt SBPL, Linux bubblewrap
 * (`bwrap`) argv, and a structured Linux Landlock ABI >= 3 ruleset descriptor.
 * Windows has no Seatbelt or Landlock backend and fails closed so the hook
 * remains the active guard there.
 */

import { NOTIFY_SECRET_KEYS } from '../decision/notify-secret-keys';

export const SEAT_SANDBOX_PROTOCOL = 1 as const;
export const SEAT_SANDBOX_ENV = 'REPO_HARNESS_SEAT_SANDBOX' as const;
export const SEAT_SANDBOX_POLICY_ENV = 'REPO_HARNESS_SEAT_SANDBOX_POLICY' as const;
export const SEAT_SANDBOX_SBPL_HEADER = '; repo-harness-seat-sandbox-v1' as const;
/** Secret env vars always scrubbed from seat environments and launch `env -u` prefixes. */
export const SEAT_SANDBOX_SCRUB_ENV_KEYS: readonly string[] = Object.freeze([...NOTIFY_SECRET_KEYS, 'OSC7577_TOKEN']);

export const SEAT_SANDBOX_HOSTS = ['claude', 'codex', 'pi', 'antigravity'] as const;
export type SeatSandboxHost = (typeof SEAT_SANDBOX_HOSTS)[number];

export const SEAT_SANDBOX_EDIT_SCOPES = ['workspace', 'tmp_only', 'none'] as const;
export type SeatSandboxEditScope = (typeof SEAT_SANDBOX_EDIT_SCOPES)[number];

export type SeatSandboxPlatform = 'darwin' | 'linux';

export const PI_SEAT_BEARER_FILE = 'token.json';

export interface PiSeatCredentialPaths {
  readonly bearerDirectory: string;
  readonly nativeAuthFiles: readonly string[];
  /**
   * Linux only: the canonical native extensions directory, already one of `extraReadOnlyPaths`. `bwrap` cannot
   * mount on a symlink, so it binds this directory on the empty `<hostConfigDir>/extensions` directory.
   */
  readonly nativeExtensionsDirectory?: string;
}

export type SeatSandboxErrorCode =
  | 'seat_sandbox_unsupported_platform'
  | 'seat_sandbox_invalid_path'
  | 'seat_sandbox_invalid_host'
  | 'seat_sandbox_invalid_scope'
  | 'seat_sandbox_invalid_argv'
  | 'seat_sandbox_symlink_rejected'
  | 'seat_sandbox_linux_scan_incomplete'
  | 'seat_sandbox_policy_write_failed';

export class SeatSandboxError extends Error {
  constructor(readonly code: SeatSandboxErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SeatSandboxError';
  }
}

export interface SeatSandboxProfileInput {
  readonly host: SeatSandboxHost;
  readonly editScope: SeatSandboxEditScope;
  /** Canonical absolute POSIX HOME directory. */
  readonly homeDir: string;
  /** Canonical absolute POSIX temp root (e.g. resolved TMPDIR). */
  readonly tmpDir: string;
  /** Canonical launcher-owned temp root for a read-only Claude Code seat. */
  readonly claudeTempDir?: string | null;
  /** Required when `editScope === 'workspace'`; on non-workspace scopes, mounted read-only on Linux and write-denied even under a writable ancestor. */
  readonly repoRoot?: string | null;
  /** Optional canonical managed worktree root writable when `editScope === 'workspace'`. */
  readonly managedWorktreeRoot?: string | null;
  /** Optional verified extra writable directories (e.g. hc socket dir or handoff dir). */
  readonly extraWritableDirs?: readonly string[];
  /** Optional canonical directories always write-denied even if below a writable ancestor (e.g. read-only seat git common dir). */
  readonly extraProtectedWriteDirs?: readonly string[];
  /** Optional canonical read-only paths mounted on Linux (`--ro-bind-try`) so `$HOME`-installed toolchains stay executable under `--tmpfs $HOME`. */
  readonly extraReadOnlyPaths?: readonly string[];
  /** A custom runtime home selects the active mailbox but does not remove the default home's protections. */
  readonly repoHarnessHomeDir?: string | null;
  /** Linux only. The resolver confirmed that the inactive mailbox does not exist. */
  readonly inactiveMailboxMissing?: true;
  /** Optional canonical active host config directory override (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`). */
  readonly hostConfigDir?: string | null;
  readonly piCredentials?: PiSeatCredentialPaths;
  /** Optional canonical OS shared temp root (defaults to `'/tmp'`); isolated with `--tmpfs` on Linux unless explicitly shared. */
  readonly systemTmpDir?: string | null;
  /** Existing foreign directories overlaid with `--tmpfs` on Linux when host `systemTmpDir` is shared. */
  readonly hiddenOverlayDirs?: readonly string[];
  /** Existing UNIX domain sockets (e.g. `HC_SOCKET`) bound literally without exposing their parent directory. */
  readonly runtimeSocketPaths?: readonly string[];
  /** Existing non-template credential files discovered for Linux `bwrap --ro-bind /dev/null` masks. */
  readonly discoveredMaskedFiles?: readonly string[];
  /** Existing `~/.ssh/id_*.pub` files discovered for Linux `bwrap` re-bind inside `--tmpfs ~/.ssh`. */
  readonly discoveredSshPublicKeys?: readonly string[];
}

export interface SeatSandboxProfileV1 {
  readonly protocol: typeof SEAT_SANDBOX_PROTOCOL;
  readonly host: SeatSandboxHost;
  readonly editScope: SeatSandboxEditScope;
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly claudeTempDir: string | null;
  readonly systemTmpDir: string;
  readonly sharedHostTmp: boolean;
  readonly repoRoot: string | null;
  readonly managedWorktreeRoot: string | null;
  /** Required workspace/temp/extra writable roots. */
  readonly requiredWritableDirs: readonly string[];
  /** Permitted host runtime state & AGENT_OUTPUT directories (created and validated on Linux before binding). */
  readonly hostWritableDirs: readonly string[];
  /** All writable directories (`requiredWritableDirs` + `hostWritableDirs`), deduplicated. */
  readonly writableDirs: readonly string[];
  /** Specific writable host state files outside writable directories (prepared and validated on Linux before binding). */
  readonly writableLiteralFiles: readonly string[];
  /** Existing UNIX domain sockets (e.g. `HC_SOCKET`) bound literally without exposing their parent directory. */
  readonly runtimeSocketPaths: readonly string[];
  /** Read-only config files/directories inside `homeDir` that the active host needs mounted on Linux. */
  readonly hostReadOnlyPaths: readonly string[];
  /** Extra canonical read-only paths (e.g. `$HOME/.bun`, `$HOME/.local/bin`) mounted on Linux. */
  readonly extraReadOnlyPaths: readonly string[];
  /** Config/hook/skill directories always write-denied even if below a writable ancestor. */
  readonly protectedWriteDirs: readonly string[];
  /** Config/auth files always write-denied even if below a writable ancestor. */
  readonly protectedWriteFiles: readonly string[];
  /** Active host's own runtime auth file(s) allowed for `file-read-data`. */
  readonly allowedAuthFiles: readonly string[];
  /** The other 3 hosts' runtime auth files denied for `file-read-data`. */
  readonly deniedAuthFiles: readonly string[];
  readonly piCredentials?: PiSeatCredentialPaths;
  /** The one read-only `bwrap` bind whose source and target differ. */
  readonly piExtensionsMount?: { readonly source: string; readonly target: string };
  /** Repo-harness notify secret env files denied for `file-read-data` / masked on Linux. */
  readonly deniedNotifyEnvFiles: readonly string[];
  /** Only the active mailbox needs a host mount point and can supply a socket. */
  readonly mailboxDirectory: string;
  readonly inactiveMailboxMissing?: true;
  /** Keychain directories/files denied on macOS (empty for user Keychains per A1; System.keychain stays denied). */
  readonly deniedKeychainDirs: readonly string[];
  readonly deniedKeychainFiles: readonly string[];
  /** Existing credential files masked with `/dev/null` under Linux `bwrap`. */
  readonly maskedReadFiles: readonly string[];
  /** Foreign directories overlaid with `--tmpfs` under Linux `bwrap` when host `systemTmpDir` is shared. */
  readonly hiddenOverlayDirs: readonly string[];
  readonly sshDir: string;
  readonly sshPublicKeys: readonly string[];
  /**
   * Owner Decision A1 (#4049): macOS `claude` and `gh` CLI authenticate via `/usr/bin/security`
   * reading `~/Library/Keychains/login.keychain-db`. Seatbelt keeps Keychain writes and
   * `/Library/Keychains/System.keychain` denied while allowing read-only user Keychain + `/usr/bin/security`;
   * direct `security` Bash invocations remain blocked by `PreToolUse.bash`.
   */
  readonly allowMacOsKeychainRead: true;
}

export const LANDLOCK_FS_ACCESS_FLAGS = [
  'LANDLOCK_ACCESS_FS_EXECUTE',
  'LANDLOCK_ACCESS_FS_WRITE_FILE',
  'LANDLOCK_ACCESS_FS_READ_FILE',
  'LANDLOCK_ACCESS_FS_READ_DIR',
  'LANDLOCK_ACCESS_FS_REMOVE_DIR',
  'LANDLOCK_ACCESS_FS_REMOVE_FILE',
  'LANDLOCK_ACCESS_FS_MAKE_CHAR',
  'LANDLOCK_ACCESS_FS_MAKE_DIR',
  'LANDLOCK_ACCESS_FS_MAKE_REG',
  'LANDLOCK_ACCESS_FS_MAKE_SOCK',
  'LANDLOCK_ACCESS_FS_MAKE_FIFO',
  'LANDLOCK_ACCESS_FS_MAKE_BLOCK',
  'LANDLOCK_ACCESS_FS_MAKE_SYM',
  'LANDLOCK_ACCESS_FS_REFER',
  'LANDLOCK_ACCESS_FS_TRUNCATE',
] as const;

export interface SeatLandlockRulesetV1 {
  readonly protocol: typeof SEAT_SANDBOX_PROTOCOL;
  readonly minAbi: 3;
  readonly handledAccessFs: readonly (typeof LANDLOCK_FS_ACCESS_FLAGS)[number][];
  readonly readOnlyPaths: readonly string[];
  readonly readWritePaths: readonly string[];
  readonly protectedWritePaths: readonly string[];
  readonly deniedReadPaths: readonly string[];
  readonly allowedAuthPaths: readonly string[];
}

const HOST_SET: ReadonlySet<string> = new Set(SEAT_SANDBOX_HOSTS);
const SCOPE_SET: ReadonlySet<string> = new Set(SEAT_SANDBOX_EDIT_SCOPES);

const LINUX_SYSTEM_READONLY_ROOTS: readonly string[] = [
  '/bin',
  '/etc',
  '/lib',
  '/lib64',
  '/opt',
  '/sbin',
  '/usr',
  '/var',
];

const HOST_AUTH_RELATIVE: Readonly<Record<SeatSandboxHost, readonly string[]>> = {
  claude: ['.claude/.credentials.json'],
  codex: ['.codex/auth.json'],
  pi: ['.pi/agent/auth.json'],
  antigravity: ['.gemini/antigravity-cli/antigravity-oauth-token'],
};

/** The runtime auth store of every seat host under `homeDir`. */
export function seatHostAuthFiles(homeDir: string): readonly string[] {
  return SEAT_SANDBOX_HOSTS.flatMap(host => HOST_AUTH_RELATIVE[host].map(rel => joinHome(homeDir, rel)));
}

const HOST_WRITABLE_DIRS_RELATIVE: Readonly<Record<SeatSandboxHost, readonly string[]>> = {
  claude: [
    '.claude/projects',
    '.claude/plans',
    '.claude/todos',
    '.claude/debug',
    '.claude/statsig',
    '.claude/shell-snapshots',
    '.claude/session-env',
    '.claude/sessions',
    '.claude/plugins/cache',
    '.claude/plugins/store',
    '.claude/ide',
    '.claude/cache',
  ],
  // Codex initializes SQLite DBs (+ WAL/SHM/journal sidecars), models_cache.json, and installation_id
  // directly under ~/.codex; config.toml, auth.json, and skills remain write-protected below.
  codex: [
    '.codex',
    '.codex/memories',
    '.codex/sessions',
    '.codex/tmp',
    '.codex/.tmp',
    '.codex/thread-writer-locks',
    '.codex/log',
  ],
  // Pi writes trust.json/settings.json lockfiles directly under ~/.pi/agent; settings.json, models.json,
  // and auth.json remain write-protected below.
  pi: [
    '.pi/agent',
    '.pi/agent/sessions',
    '.pi/agent/cache',
    '.pi/agent/logs',
  ],
  // Antigravity writes conversation SQLite DBs, summaries, presence locks, and MCP schema caches directly
  // under ~/.gemini/antigravity-cli; antigravity-oauth-token and ~/.gemini/config remain write-protected below.
  antigravity: [
    '.gemini/antigravity/brain',
    '.gemini/antigravity-cli',
    '.gemini/antigravity-cli/brain',
    '.gemini/antigravity-ide/brain',
    '.gemini/antigravity/code_tracker',
    '.gemini/antigravity-cli/cache',
    '.gemini/antigravity-cli/logs',
  ],
};

const HOST_WRITABLE_FILES_RELATIVE: Readonly<Record<SeatSandboxHost, readonly string[]>> = {
  claude: ['.claude.json'],
  codex: [],
  pi: [],
  antigravity: [],
};

const HOST_READONLY_PATHS_RELATIVE: Readonly<Record<SeatSandboxHost, readonly string[]>> = {
  claude: [
    '.gitconfig',
    '.claude/CLAUDE.md',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/agents',
    '.claude/hooks',
    '.claude/rules',
    '.claude/skills',
    '.claude/plugins/installed_plugins.json',
    '.claude/plugins/known_marketplaces.json',
  ],
  codex: [
    '.gitconfig',
    '.codex/AGENTS.md',
    '.codex/config.toml',
    '.codex/hooks.json',
    '.codex/agents',
    '.codex/packages',
    '.codex/skills',
    '.agents/skills',
  ],
  pi: [
    '.gitconfig',
    '.pi/packages',
    '.pi/agent/extensions',
    '.pi/agent/settings.json',
    '.pi/agent/models.json',
  ],
  antigravity: [
    '.gitconfig',
    '.gemini/config',
    '.agents/skills',
  ],
};

const PROTECTED_WRITE_DIRS_RELATIVE: readonly string[] = [
  '.gemini/config',
  '.claude/agents',
  '.claude/hooks',
  '.claude/rules',
  '.claude/skills',
  '.codex/agents',
  '.codex/packages',
  '.codex/skills',
  '.pi/packages',
  '.pi/agent/extensions',
  '.agents/skills',
];

const PROTECTED_WRITE_FILES_RELATIVE: readonly string[] = [
  '.claude/CLAUDE.md',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/plugins/installed_plugins.json',
  '.codex/AGENTS.md',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.pi/agent/settings.json',
  '.pi/agent/models.json',
  '.pi/agent/auth.json',
  '.codex/auth.json',
  '.claude/.credentials.json',
  '.gemini/antigravity-cli/antigravity-oauth-token',
];

export function isSeatSandboxSupportedPlatform(platform: string): platform is SeatSandboxPlatform {
  return platform === 'darwin' || platform === 'linux';
}

function assertCanonicalPosixPath(value: unknown, label: string, options?: { readonly forbidRoot?: boolean }): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} must be a non-empty POSIX path.`);
  }
  if (!value.startsWith('/') || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} must be a canonical absolute POSIX path without control characters.`);
  }
  const trimmed = value.length > 1 ? value.replace(/\/+$/u, '') : value;
  if (options?.forbidRoot && trimmed === '/') {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} cannot be the filesystem root '/'.`);
  }
  const parts = trimmed.split('/').slice(1);
  if (trimmed !== '/' && parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', `${label} contains unnormalized segments: ${value}`);
  }
  return trimmed;
}

function joinHome(homeDir: string, relativePath: string): string {
  return `${homeDir}/${relativePath}`;
}

function runtimeHomePaths(root: string) {
  return { root, mailbox: `${root}/mailbox`, notifyEnv: `${root}/herdr/notify.env` };
}

function defaultRuntimeHome(homeDir: string) {
  return runtimeHomePaths(joinHome(homeDir, '.repo-harness'));
}

export function runtimeHomeProtection(profile: SeatSandboxProfileV1) {
  const standardMailbox = defaultRuntimeHome(profile.homeDir).mailbox;
  return {
    mailboxDirs: dedupe([profile.mailboxDirectory, standardMailbox]),
    inactiveMailbox: standardMailbox === profile.mailboxDirectory ? null : standardMailbox,
  };
}

function dedupe(paths: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(paths)]);
}

function isUnderOrEqual(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function isStrictlyUnder(path: string, dir: string): boolean {
  return path.startsWith(`${dir}/`);
}

/** Validate inputs and build the single canonical OS sandbox profile for one seat launch. */
export function buildSeatSandboxProfile(input: SeatSandboxProfileInput): SeatSandboxProfileV1 {
  if (!HOST_SET.has(input.host)) {
    throw new SeatSandboxError('seat_sandbox_invalid_host', `Unsupported seat sandbox host: ${String(input.host)}`);
  }
  if (!SCOPE_SET.has(input.editScope)) {
    throw new SeatSandboxError('seat_sandbox_invalid_scope', `Unsupported seat sandbox edit scope: ${String(input.editScope)}`);
  }

  const homeDir = assertCanonicalPosixPath(input.homeDir, 'homeDir', { forbidRoot: true });
  const tmpDir = assertCanonicalPosixPath(input.tmpDir, 'tmpDir', { forbidRoot: true });
  const claudeTempDir = input.claudeTempDir == null
    ? null
    : assertCanonicalPosixPath(input.claudeTempDir, 'claudeTempDir', { forbidRoot: true });
  const repoRoot = input.repoRoot == null
    ? null
    : assertCanonicalPosixPath(input.repoRoot, 'repoRoot', { forbidRoot: true });
  const managedWorktreeRoot = input.managedWorktreeRoot == null
    ? null
    : assertCanonicalPosixPath(input.managedWorktreeRoot, 'managedWorktreeRoot', { forbidRoot: true });

  if (input.editScope === 'workspace' && repoRoot === null) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'repoRoot is required when editScope is workspace.');
  }

  const extraWritableDirs = (input.extraWritableDirs ?? []).map((dir, index) =>
    assertCanonicalPosixPath(dir, `extraWritableDirs[${index}]`, { forbidRoot: true }),
  );
  const extraProtectedWriteDirs = (input.extraProtectedWriteDirs ?? []).map((dir, index) =>
    assertCanonicalPosixPath(dir, `extraProtectedWriteDirs[${index}]`, { forbidRoot: true }),
  );
  const extraReadOnlyPaths = dedupe((input.extraReadOnlyPaths ?? []).map((dir, index) =>
    assertCanonicalPosixPath(dir, `extraReadOnlyPaths[${index}]`, { forbidRoot: true }),
  ));
  const standardHome = defaultRuntimeHome(homeDir);
  const activeHome = input.repoHarnessHomeDir == null
    ? standardHome
    : runtimeHomePaths(assertCanonicalPosixPath(input.repoHarnessHomeDir, 'repoHarnessHomeDir', { forbidRoot: true }));
  if (isUnderOrEqual(activeHome.root, standardHome.mailbox) || isUnderOrEqual(standardHome.root, activeHome.mailbox)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', "Invalid REPO_HARNESS_HOME. Neither runtime home can be at or below the other home's mailbox directory.");
  }
  const hostConfigDir = input.hostConfigDir == null
    ? null
    : assertCanonicalPosixPath(input.hostConfigDir, 'hostConfigDir', { forbidRoot: true });
  const piCredentials = input.piCredentials;
  if (piCredentials !== undefined && (input.host !== 'pi' || hostConfigDir === null)) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'Pi access-only credentials require an isolated Pi config directory.');
  }
  const bearerDirectory = piCredentials === undefined ? undefined
    : assertCanonicalPosixPath(piCredentials.bearerDirectory, 'piCredentials.bearerDirectory', { forbidRoot: true });
  const nativeAuthFiles = (piCredentials?.nativeAuthFiles ?? []).map(file =>
    assertCanonicalPosixPath(file, 'piCredentials.nativeAuthFiles', { forbidRoot: true }));
  const piExtensionsMount = piCredentials?.nativeExtensionsDirectory === undefined ? undefined : {
    source: assertCanonicalPosixPath(piCredentials.nativeExtensionsDirectory, 'piCredentials.nativeExtensionsDirectory', { forbidRoot: true }),
    target: `${hostConfigDir!}/extensions`,
  };
  if (piExtensionsMount !== undefined) {
    const { source } = piExtensionsMount;
    if (!extraReadOnlyPaths.includes(source)) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', 'The native Pi extensions directory must already be a read-only grant.');
    }
    if (isUnderOrEqual(source, hostConfigDir!)
      || [hostConfigDir!, bearerDirectory!, ...nativeAuthFiles].some(path => isUnderOrEqual(path, source))) {
      throw new SeatSandboxError('seat_sandbox_invalid_path', 'The native Pi extensions directory overlaps private seat state or the native auth store.');
    }
  }
  if (hostConfigDir !== null && hostConfigDir === homeDir) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'hostConfigDir cannot be equal to homeDir.');
  }
  const systemTmpDir = input.systemTmpDir == null
    ? '/tmp'
    : assertCanonicalPosixPath(input.systemTmpDir, 'systemTmpDir', { forbidRoot: true });
  const hiddenOverlayDirs = dedupe((input.hiddenOverlayDirs ?? []).map((dir, index) =>
    assertCanonicalPosixPath(dir, `hiddenOverlayDirs[${index}]`, { forbidRoot: true }),
  ));
  const runtimeSocketPaths = dedupe((input.runtimeSocketPaths ?? []).map((sock, index) =>
    assertCanonicalPosixPath(sock, `runtimeSocketPaths[${index}]`, { forbidRoot: true }),
  ).filter(sock => activeHome.root === standardHome.root || !isUnderOrEqual(sock, standardHome.mailbox)));
  const sharedHostTmp = managedWorktreeRoot === systemTmpDir || extraWritableDirs.includes(systemTmpDir);
  const discoveredMaskedFiles = (input.discoveredMaskedFiles ?? []).map((file, index) =>
    assertCanonicalPosixPath(file, `discoveredMaskedFiles[${index}]`, { forbidRoot: true }),
  );
  const discoveredSshPublicKeys = (input.discoveredSshPublicKeys ?? []).map((file, index) =>
    assertCanonicalPosixPath(file, `discoveredSshPublicKeys[${index}]`, { forbidRoot: true }),
  );

  const requiredWritable: string[] = [];
  if (input.editScope === 'workspace') {
    requiredWritable.push(repoRoot!);
    if (managedWorktreeRoot !== null) requiredWritable.push(managedWorktreeRoot);
    requiredWritable.push(tmpDir);
  } else if (input.editScope === 'tmp_only') {
    requiredWritable.push(tmpDir);
  }
  requiredWritable.push(...extraWritableDirs);

  const repoHarnessReadOnlyFiles = [
    `${standardHome.root}/config.json`,
    `${activeHome.root}/config.json`,
    `${activeHome.root}/registered-repos.json`,
  ];
  const repoHarnessReadOnlyDirs = [`${activeHome.root}/bots`];

  const overrideHostWritableDirs: string[] = [];
  const overrideHostReadOnlyPaths: string[] = [];
  const overrideProtectedWriteDirs: string[] = [];
  const overrideProtectedWriteFiles: string[] = [];
  let activeAuthFiles: readonly string[] = HOST_AUTH_RELATIVE[input.host].map(rel => joinHome(homeDir, rel));

  if (hostConfigDir !== null && input.host === 'claude') {
    activeAuthFiles = [`${hostConfigDir}/.credentials.json`];
    overrideHostWritableDirs.push(
      'projects', 'plans', 'todos', 'debug', 'statsig', 'shell-snapshots',
      'session-env', 'sessions', 'plugins/cache', 'plugins/store', 'ide', 'cache',
    );
    overrideHostReadOnlyPaths.push(
      'CLAUDE.md', 'settings.json', 'settings.local.json', 'agents', 'hooks', 'rules', 'skills',
      'plugins/installed_plugins.json', 'plugins/known_marketplaces.json',
    );
    overrideProtectedWriteDirs.push('agents', 'hooks', 'rules', 'skills');
    overrideProtectedWriteFiles.push('CLAUDE.md', 'settings.json', 'settings.local.json', 'plugins/installed_plugins.json', '.credentials.json');
  } else if (hostConfigDir !== null && input.host === 'codex') {
    activeAuthFiles = [`${hostConfigDir}/auth.json`];
    overrideHostWritableDirs.push('', 'memories', 'sessions', 'tmp', '.tmp', 'thread-writer-locks', 'log');
    overrideHostReadOnlyPaths.push('AGENTS.md', 'config.toml', 'hooks.json', 'agents', 'packages', 'skills');
    overrideProtectedWriteDirs.push('agents', 'packages', 'skills');
    overrideProtectedWriteFiles.push('AGENTS.md', 'config.toml', 'hooks.json', 'auth.json');
  } else if (hostConfigDir !== null && input.host === 'pi') {
    activeAuthFiles = [`${hostConfigDir}/auth.json`];
    overrideHostWritableDirs.push('', ...(piCredentials === undefined ? ['sessions'] : []), 'cache', 'logs');
    overrideHostReadOnlyPaths.push('extensions', 'settings.json', 'models.json');
    overrideProtectedWriteDirs.push('extensions');
    overrideProtectedWriteFiles.push('settings.json', 'models.json', 'auth.json');
  }

  const joinConfigDir = (rel: string): string => (rel === '' ? hostConfigDir! : `${hostConfigDir!}/${rel}`);
  const useOverrideConfig = hostConfigDir !== null && input.host !== 'antigravity';
  const hostWritableDirs = dedupe([
    ...(useOverrideConfig
      ? overrideHostWritableDirs.map(joinConfigDir)
      : HOST_WRITABLE_DIRS_RELATIVE[input.host].map(rel => joinHome(homeDir, rel))),
    ...(claudeTempDir === null ? [] : [claudeTempDir]),
  ]);
  const writableLiteralFiles = dedupe(HOST_WRITABLE_FILES_RELATIVE[input.host].map(rel => joinHome(homeDir, rel)));
  const baseReadOnlyForOverride = input.host === 'codex'
    ? [joinHome(homeDir, '.gitconfig'), joinHome(homeDir, '.agents/skills')]
    : input.host === 'pi'
      ? [joinHome(homeDir, '.gitconfig'), joinHome(homeDir, '.pi/packages')]
      : [joinHome(homeDir, '.gitconfig')];
  const hostReadOnlyPaths = dedupe([
    ...(useOverrideConfig
      ? [...baseReadOnlyForOverride, ...overrideHostReadOnlyPaths.map(joinConfigDir)]
      : HOST_READONLY_PATHS_RELATIVE[input.host].map(rel => joinHome(homeDir, rel))),
    ...repoHarnessReadOnlyFiles,
    ...repoHarnessReadOnlyDirs,
  ]);
  const requiredWritableDirs = dedupe(requiredWritable);
  const writableDirs = dedupe([...requiredWritableDirs, ...hostWritableDirs]);

  const protectedWriteDirs = dedupe([
    ...PROTECTED_WRITE_DIRS_RELATIVE.map(rel => joinHome(homeDir, rel)),
    ...(useOverrideConfig ? overrideProtectedWriteDirs.map(joinConfigDir) : []),
    ...repoHarnessReadOnlyDirs,
    ...(input.editScope !== 'workspace' && repoRoot !== null ? [repoRoot] : []),
    ...extraProtectedWriteDirs,
    ...(bearerDirectory === undefined ? [] : [bearerDirectory]),
    ...(piExtensionsMount === undefined ? [] : [piExtensionsMount.source]),
  ]);
  const protectedWriteFiles = dedupe([
    ...PROTECTED_WRITE_FILES_RELATIVE.map(rel => joinHome(homeDir, rel)),
    ...(useOverrideConfig ? overrideProtectedWriteFiles.map(joinConfigDir) : []),
    ...repoHarnessReadOnlyFiles,
    ...nativeAuthFiles,
  ]);

  const allowedAuthFiles = dedupe(activeAuthFiles);
  const allowedAuthSet = new Set(allowedAuthFiles);
  if (nativeAuthFiles.some(file => allowedAuthSet.has(file))) {
    throw new SeatSandboxError('seat_sandbox_invalid_path', 'Pi access-only credentials cannot use the native auth store.');
  }
  const deniedAuthFiles = dedupe(
    SEAT_SANDBOX_HOSTS
      .filter(candidate => candidate !== input.host)
      .flatMap(candidate => HOST_AUTH_RELATIVE[candidate].map(rel => joinHome(homeDir, rel)))
      .filter(path => !allowedAuthSet.has(path)),
  );

  const deniedNotifyEnvFiles = dedupe([activeHome.notifyEnv, standardHome.notifyEnv]);
  // A bind does not carry the masks of its source, so each mask under the source also applies under the target.
  const stagedMaskedFiles = piExtensionsMount === undefined ? [] : discoveredMaskedFiles
    .filter(path => isStrictlyUnder(path, piExtensionsMount.source))
    .map(path => `${piExtensionsMount.target}${path.slice(piExtensionsMount.source.length)}`);
  const maskedReadFiles = dedupe([...discoveredMaskedFiles, ...stagedMaskedFiles].filter(path => !allowedAuthSet.has(path)));
  const sshDir = joinHome(homeDir, '.ssh');
  const sshPublicKeys = dedupe(discoveredSshPublicKeys.filter(path => isUnderOrEqual(path, sshDir)));

  return Object.freeze({
    protocol: SEAT_SANDBOX_PROTOCOL,
    host: input.host,
    editScope: input.editScope,
    homeDir,
    tmpDir,
    claudeTempDir,
    systemTmpDir,
    sharedHostTmp,
    repoRoot,
    managedWorktreeRoot,
    requiredWritableDirs,
    hostWritableDirs,
    writableDirs,
    writableLiteralFiles,
    runtimeSocketPaths,
    hostReadOnlyPaths,
    extraReadOnlyPaths,
    protectedWriteDirs,
    protectedWriteFiles,
    allowedAuthFiles,
    deniedAuthFiles,
    ...(bearerDirectory === undefined ? {} : { piCredentials: { bearerDirectory, nativeAuthFiles } }),
    ...(piExtensionsMount === undefined ? {} : { piExtensionsMount }),
    deniedNotifyEnvFiles,
    mailboxDirectory: activeHome.mailbox,
    ...(input.inactiveMailboxMissing ? { inactiveMailboxMissing: true as const } : {}),
    deniedKeychainDirs: Object.freeze([]),
    deniedKeychainFiles: Object.freeze(['/Library/Keychains/System.keychain']),
    maskedReadFiles,
    hiddenOverlayDirs,
    sshDir,
    sshPublicKeys,
    allowMacOsKeychainRead: true as const,
  });
}

function sbplString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Required writable subdirectories strictly inside a write-protected `repoRoot`
 * (e.g. `<repoRoot>/.git` for `orchestrator`/`advisor`) that must be re-allowed
 * after `repoRoot` is overlaid read-only, unless another protected dir covers them.
 */
function reallowedProtectedSubdirs(profile: SeatSandboxProfileV1): readonly string[] {
  if (profile.editScope === 'workspace' || profile.repoRoot === null) return [];
  const repoRoot = profile.repoRoot;
  return profile.requiredWritableDirs.filter(
    dir => isStrictlyUnder(dir, repoRoot)
      && !profile.protectedWriteDirs.some(other => other !== repoRoot && isUnderOrEqual(dir, other)),
  );
}

/**
 * Escape POSIX path characters for an SBPL `(regex #"...")` literal.
 */
function escapeSbplRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/"/gu, '\\"');
}

function seatbeltWritableFilePredicates(profile: SeatSandboxProfileV1): string[] {
  const predicates: string[] = [];
  for (const file of profile.writableLiteralFiles) {
    predicates.push(`(literal ${sbplString(file)})`);
    // Claude Code persists ~/.claude.json via atomic temp-sibling write + rename.
    // Separate anchored regexes avoid `$` inside parentheses and `[._-]`, which macOS `sandbox-exec` miscompiles.
    if (profile.host === 'claude') {
      const escaped = escapeSbplRegex(file);
      predicates.push(`(regex #"^${escaped}\\.tmp$")`);
      predicates.push(`(regex #"^${escaped}\\.tmp\\.[^/]+$")`);
    }
  }
  return predicates;
}

/**
 * Render macOS Seatbelt SBPL from a validated `SeatSandboxProfileV1`.
 *
 * Uses `file-read-data` (not `file-read*`) for I1 credential denies so metadata
 * lookups (`ls -la ~/.ssh`, `git status -- .env`) keep working while reading
 * any byte of a credential store fails closed with `EPERM`. Separate regex
 * predicates avoid `$` inside parentheses and `[._-]`, which macOS
 * `sandbox-exec` miscompiles. `com.apple.SecurityServer` Mach IPC stays open
 * so TLS/HTTPS keeps working.
 */
export function renderSeatbeltProfile(profile: SeatSandboxProfileV1): string {
  const allowWritePredicates: string[] = [
    '(literal "/dev/null")',
    '(literal "/dev/tty")',
    '(literal "/dev/ptmx")',
    '(subpath "/dev/fd")',
    '(regex #"^/dev/ttys[0-9]+$")',
    ...profile.writableDirs.map(dir => `(subpath ${sbplString(dir)})`),
    ...seatbeltWritableFilePredicates(profile),
  ];

  const { mailboxDirs, inactiveMailbox } = runtimeHomeProtection(profile);
  const mailboxPredicates = mailboxDirs.map(dir => `(subpath ${sbplString(dir)})`);
  const runtimePredicates = [
    ...profile.deniedNotifyEnvFiles.map(file => `(literal ${sbplString(file)})`),
    ...mailboxPredicates,
  ];
  const denyWritePredicates: string[] = [
    ...profile.protectedWriteDirs.map(dir => `(subpath ${sbplString(dir)})`),
    ...profile.protectedWriteFiles.map(file => `(literal ${sbplString(file)})`),
    ...(inactiveMailbox === null ? mailboxPredicates : []),
  ];

  const allHostAuthLiterals = dedupe([...profile.allowedAuthFiles, ...profile.deniedAuthFiles]);
  const denyReadDataPredicates: string[] = [
    '(regex #"/\\.[Ee][Nn][Vv]$")',
    '(regex #"/\\.[Ee][Nn][Vv][Rr][Cc]$")',
    '(regex #"/\\.[Ee][Nn][Vv]\\.[^/]+$")',
    '(regex #"/\\.[Ee][Nn][Vv]_[^/]+$")',
    '(regex #"/\\.[Ee][Nn][Vv]-[^/]+$")',
    '(regex #"/\\.[Ss][Ss][Hh]/[Ii][Dd]_[^/]+$")',
    '(regex #"/[Aa][Uu][Tt][Hh]\\.[Jj][Ss][Oo][Nn]$")',
    '(regex #"/[^/]*[Cc][Rr][Ee][Dd][Ee][Nn][Tt][Ii][Aa][Ll][Ss][^/]*\\.[Jj][Ss][Oo][Nn]$")',
    '(regex #"/[Ss][Ee][Cc][Rr][Ee][Tt][Ss]\\.[Jj][Ss][Oo][Nn]$")',
    '(regex #"/[Tt][Oo][Kk][Ee][Nn]\\.[Jj][Ss][Oo][Nn]$")',
    ...allHostAuthLiterals.map(file => `(literal ${sbplString(file)})`),
    ...(profile.piCredentials?.nativeAuthFiles ?? []).map(file => `(literal ${sbplString(file)})`),
    ...runtimePredicates,
    ...profile.deniedKeychainDirs.map(dir => `(subpath ${sbplString(dir)})`),
    ...profile.deniedKeychainFiles.map(file => `(literal ${sbplString(file)})`),
  ];

  const allowReadDataPredicates: string[] = [
    '(regex #"/\\.[Ee][Nn][Vv]\\.[Ee][Xx][Aa][Mm][Pp][Ll][Ee]$")',
    '(regex #"/\\.[Ee][Nn][Vv]\\.[Ss][Aa][Mm][Pp][Ll][Ee]$")',
    '(regex #"/\\.[Ee][Nn][Vv]\\.[Tt][Ee][Mm][Pp][Ll][Aa][Tt][Ee]$")',
    '(regex #"/\\.[Ss][Ss][Hh]/[Ii][Dd]_[^/]+\\.[Pp][Uu][Bb]$")',
    ...profile.allowedAuthFiles.map(file => `(literal ${sbplString(file)})`),
    ...(profile.piCredentials === undefined ? [] : [`(literal ${sbplString(`${profile.piCredentials.bearerDirectory}/${PI_SEAT_BEARER_FILE}`)})`]),
  ];

  const reallowedWritableDirs = reallowedProtectedSubdirs(profile);
  const lines = [
    SEAT_SANDBOX_SBPL_HEADER,
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write*\n  ${allowWritePredicates.join('\n  ')})`,
    `(deny file-write*\n  ${denyWritePredicates.join('\n  ')})`,
    ...(reallowedWritableDirs.length > 0
      ? [`(allow file-write*\n  ${reallowedWritableDirs.map(dir => `(subpath ${sbplString(dir)})`).join('\n  ')})`]
      : []),
    // A custom home can be inside a re-allowed directory. File denials alone do not block UNIX socket connections.
    ...(inactiveMailbox === null ? [] : [
      `(deny file-write*\n  ${runtimePredicates.join('\n  ')})`,
      `(deny network-outbound (subpath ${sbplString(inactiveMailbox)}))`,
    ]),
    `(deny file-read-data\n  ${denyReadDataPredicates.join('\n  ')})`,
    `(allow file-read-data\n  ${allowReadDataPredicates.join('\n  ')})`,
    '',
  ];
  return lines.join('\n');
}

function assertCommandArgv(commandArgv: readonly string[]): void {
  if (commandArgv.length === 0 || commandArgv.some(arg => typeof arg !== 'string' || arg.includes('\0')) || commandArgv[0]!.length === 0) {
    throw new SeatSandboxError('seat_sandbox_invalid_argv', 'Sandboxed command argv must contain a non-empty executable and no NUL bytes.');
  }
}

/**
 * Build the Linux `bwrap` argv from a validated `SeatSandboxProfileV1`.
 *
 * Mounts `/` read-only and overlays the entire `homeDir` with `--tmpfs` so
 * unmounted home files (`~/.env`, `~/.ssh/id_*`, other hosts' auth stores,
 * user files) are inaccessible by construction. Re-binds only the active
 * host's read-only auth/config, `~/.ssh/id_*.pub`, and pre-created writable
 * directories/files with strict `--bind`, then overlays protected config paths
 * inside writable directories read-only and masks discovered credential files
 * with `/dev/null`.
 */
export function buildBwrapArgv(
  profile: SeatSandboxProfileV1,
  commandArgv: readonly string[],
  options: { readonly bwrapBin?: string } = {},
): readonly string[] {
  assertCommandArgv(commandArgv);
  const bwrapBin = options.bwrapBin ?? 'bwrap';
  if (!bwrapBin || bwrapBin.includes('\0')) {
    throw new SeatSandboxError('seat_sandbox_invalid_argv', 'bwrapBin must be a non-empty executable path.');
  }

  const args: string[] = [
    bwrapBin,
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--die-with-parent',
  ];
  const isolateSystemTmp = !profile.sharedHostTmp;
  const homeInsideSystemTmp = isUnderOrEqual(profile.homeDir, profile.systemTmpDir);
  if (isolateSystemTmp && homeInsideSystemTmp) {
    args.push('--tmpfs', profile.systemTmpDir);
  }
  // Hide the entire host HOME by construction; only explicit allowlisted entries are re-bound below.
  args.push('--tmpfs', profile.homeDir);
  if (isolateSystemTmp && !homeInsideSystemTmp) {
    args.push('--tmpfs', profile.systemTmpDir);
  }

  for (const authFile of profile.allowedAuthFiles) {
    args.push('--ro-bind-try', authFile, authFile);
  }
  const extensions = profile.piExtensionsMount;
  for (const roPath of profile.hostReadOnlyPaths) {
    if (roPath === extensions?.target) continue;
    args.push('--ro-bind-try', roPath, roPath);
  }
  for (const roPath of profile.extraReadOnlyPaths) {
    args.push('--ro-bind-try', roPath, roPath);
  }
  if (profile.editScope !== 'workspace' && profile.repoRoot !== null && !profile.extraReadOnlyPaths.includes(profile.repoRoot)) {
    args.push('--ro-bind-try', profile.repoRoot, profile.repoRoot);
  }

  args.push('--tmpfs', profile.sshDir);
  for (const pubKey of profile.sshPublicKeys) {
    args.push('--ro-bind-try', pubKey, pubKey);
  }

  // Collapse redundant nested writable dirs (e.g. ~/.codex/sessions when ~/.codex is already bound).
  // When systemTmpDir is isolated via --tmpfs, skip binding host systemTmpDir so only explicitly allowed subpaths are mounted.
  const bindableWritableDirs = isolateSystemTmp
    ? profile.writableDirs.filter(dir => dir !== profile.systemTmpDir)
    : profile.writableDirs;
  const topWritableDirs = bindableWritableDirs.filter(
    dir => !bindableWritableDirs.some(other => other !== dir && isStrictlyUnder(dir, other)),
  );
  for (const dir of topWritableDirs) {
    args.push('--bind', dir, dir);
  }
  for (const file of profile.writableLiteralFiles) {
    if (!topWritableDirs.some(dir => isUnderOrEqual(file, dir))) {
      args.push('--bind', file, file);
    }
  }

  // Re-bind protected config/auth/repo paths inside writable roots as read-only (e.g. ~/.codex/config.toml or read-only repo under /tmp).
  for (const dir of profile.protectedWriteDirs) {
    if (dir === extensions?.source || dir === extensions?.target) continue;
    if (topWritableDirs.some(writable => isUnderOrEqual(dir, writable))) {
      args.push('--ro-bind-try', dir, dir);
    }
  }
  if (extensions !== undefined) {
    // After the writable roots, which include the agent directory, so that both paths stay read-only. Strict: a missing source stops the launch.
    args.push('--ro-bind', extensions.source, extensions.source, '--ro-bind', extensions.source, extensions.target);
  }
  if (profile.repoRoot !== null && topWritableDirs.some(writable => isUnderOrEqual(profile.repoRoot!, writable))) {
    for (const dir of reallowedProtectedSubdirs(profile)) {
      args.push('--bind', dir, dir);
    }
  }
  for (const file of profile.protectedWriteFiles) {
    if (topWritableDirs.some(writable => isUnderOrEqual(file, writable))) {
      args.push('--ro-bind-try', file, file);
    }
  }

  // After every bind, so that a REPO_HARNESS_HOME inside a writable root does not expose the mailbox key or database.
  // A missing mount point would make bwrap create a directory on the parent bind.
  const mailboxDirs = profile.inactiveMailboxMissing ? [profile.mailboxDirectory] : runtimeHomeProtection(profile).mailboxDirs;
  const hiddenDirs = dedupe([...profile.hiddenOverlayDirs, ...mailboxDirs]);
  for (const hiddenDir of hiddenDirs) {
    args.push('--tmpfs', hiddenDir);
  }
  for (const sock of profile.runtimeSocketPaths) {
    const coveredByWritable = topWritableDirs.some(dir => isUnderOrEqual(sock, dir));
    const shadowedByHidden = hiddenDirs.some(dir => isUnderOrEqual(sock, dir));
    if (!coveredByWritable || shadowedByHidden) {
      args.push('--bind', sock, sock);
    }
  }

  for (const deniedAuth of profile.deniedAuthFiles) {
    if (topWritableDirs.some(writable => isUnderOrEqual(deniedAuth, writable))) {
      args.push('--ro-bind-try', '/dev/null', deniedAuth);
    }
  }
  for (const notifyEnv of profile.deniedNotifyEnvFiles) {
    if (!profile.maskedReadFiles.includes(notifyEnv) && topWritableDirs.some(writable => isUnderOrEqual(notifyEnv, writable))) {
      args.push('--ro-bind-try', '/dev/null', notifyEnv);
    }
  }
  for (const maskedFile of profile.maskedReadFiles) {
    args.push('--ro-bind', '/dev/null', maskedFile);
  }
  if (profile.piCredentials !== undefined) {
    // Bind the directory so atomic token replacement remains visible to the seat.
    const { bearerDirectory, nativeAuthFiles } = profile.piCredentials;
    args.push('--ro-bind', bearerDirectory, bearerDirectory);
    for (const file of nativeAuthFiles) args.push('--ro-bind', '/dev/null', file);
  }

  args.push('--', ...commandArgv);
  return Object.freeze(args);
}

/**
 * Project a structured Linux Landlock ABI >= 3 ruleset descriptor from the
 * same `SeatSandboxProfileV1` so Linux Landlock enforcement shares one policy
 * authority with Seatbelt and `bwrap`. Excludes `homeDir` from `readOnlyPaths`
 * so unmounted `$HOME` credential files remain inaccessible.
 */
export function buildLandlockRuleset(profile: SeatSandboxProfileV1): SeatLandlockRulesetV1 {
  const { mailboxDirs, inactiveMailbox } = runtimeHomeProtection(profile);
  return Object.freeze({
    protocol: SEAT_SANDBOX_PROTOCOL,
    minAbi: 3 as const,
    handledAccessFs: Object.freeze([...LANDLOCK_FS_ACCESS_FLAGS]),
    readOnlyPaths: dedupe([
      ...LINUX_SYSTEM_READONLY_ROOTS,
      ...profile.allowedAuthFiles,
      ...profile.hostReadOnlyPaths,
      ...profile.extraReadOnlyPaths,
      ...(profile.piCredentials === undefined ? [] : [profile.piCredentials.bearerDirectory]),
      ...(profile.editScope !== 'workspace' && profile.repoRoot !== null ? [profile.repoRoot] : []),
      ...profile.sshPublicKeys,
    ]),
    readWritePaths: dedupe([...profile.writableDirs, ...profile.writableLiteralFiles, ...profile.runtimeSocketPaths]),
    protectedWritePaths: dedupe([
      ...profile.protectedWriteDirs,
      ...profile.protectedWriteFiles,
      ...(inactiveMailbox === null ? [] : [...mailboxDirs, ...profile.deniedNotifyEnvFiles]),
    ]),
    deniedReadPaths: dedupe([
      profile.homeDir,
      profile.sshDir,
      ...profile.hiddenOverlayDirs,
      ...profile.deniedAuthFiles,
      ...(profile.piCredentials?.nativeAuthFiles ?? []),
      ...profile.deniedNotifyEnvFiles,
      ...mailboxDirs,
      ...profile.maskedReadFiles,
    ]),
    allowedAuthPaths: profile.allowedAuthFiles,
  });
}
