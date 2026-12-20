import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseJsonText } from '../../../core/evidence/file-syntax';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../core/board/google-ai-ultra-models';
import { SEAT_POOL_REASONS } from '../../../core/board/seats-dispatch/seat-pool';
import { SEAT_MAILBOX_KEY_ENV } from '../../../core/board/seats-dispatch/seat-reset';
import { PI_SEAT_BEARER_FILE } from '../../../core/security/seat-sandbox';
import { shellQuote } from '../../../core/shell-quote';
import { NATIVE_PI_AGENT_DIR_ENV } from '../../pi-agent-dir';
import { realPathOrResolved } from '../../path-identity';
import { seatMailboxKey, takeSeatMailboxKey } from '../../seat-mailbox-key';
import { resolvePiLaunchTarget, resolvePiPathTarget } from '../../pi-executable';
import { hasInheritedZaiKey, piUserPackages, runPiAsync } from '../../pi-host-probe';
import { repoHarnessHome } from '../../repo-harness-home';
import { prepareSeatSandboxWrapper, resolveCanonicalSandboxPath, seatCredentialStores, type PrepareSeatSandboxWrapperInput } from '../../runtime/seat-sandbox';

const REFRESH_INTERVAL_MS = 5 * 60_000;
const MINIMUM_TOKEN_LIFETIME_MS = 15 * 60_000;
const TOKEN_LIFETIME_FLOOR_MS = 60_000;
const REFRESH_RETRY_INITIAL_MS = 5_000;
const REFRESH_RETRY_LIMIT_MS = 60_000;
const SEAT_DIRECTORY_PREFIX = 'rh-pi-seat-';
const SEAT_DIRECTORY_NAME = new RegExp(`^${SEAT_DIRECTORY_PREFIX}([1-9]\\d{0,9})-[A-Za-z0-9]{6}$`, 'u');

class PiUltraRefreshError extends Error {}

export interface PiUltraLaunchPlan {
  readonly sandbox: Omit<PrepareSeatSandboxWrapperInput, 'env'>;
  readonly agentDirectory: string;
  readonly piIndex: number;
  readonly requiresZaiEnvAuth: boolean;
}

export function piUltraLaunchArgv(plan: PiUltraLaunchPlan, argv: readonly string[]): readonly string[] {
  return [process.execPath, fileURLToPath(import.meta.url), JSON.stringify(plan), ...argv];
}

function stagedPiUltraPaths(root: string) {
  const bearerDirectory = join(root, 'bearer');
  return { agent: join(root, 'agent'), bearerDirectory, bearerPath: join(bearerDirectory, PI_SEAT_BEARER_FILE) };
}

/** The launcher validates and replaces this file. Pool probes only inspect its metadata. */
export function hasStagedPiUltraBearer(env: NodeJS.ProcessEnv): boolean {
  const agent = env.PI_CODING_AGENT_DIR;
  if (agent === undefined || !isAbsolute(agent)) return false;
  const root = dirname(agent);
  const paths = stagedPiUltraPaths(root);
  if (paths.agent !== agent || !SEAT_DIRECTORY_NAME.test(basename(root))) return false;
  try {
    const bearer = lstatSync(paths.bearerPath, { throwIfNoEntry: false });
    if (!bearer?.isFile() || bearer.size === 0 || (bearer.mode & 0o777) !== 0o600) return false;
    const age = Date.now() - Math.floor(bearer.mtimeMs);
    return age >= 0 && age < MINIMUM_TOKEN_LIFETIME_MS - TOKEN_LIFETIME_FLOOR_MS;
  } catch {
    return false;
  }
}

function containsPath(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return fromParent !== '..' && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent);
}

function isPrivateDirectory(path: string, uid: number): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isDirectory() === true && entry.uid === uid && (entry.mode & 0o777) === 0o700;
}

function launcherIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function prepareSeatDirectory(sandbox: PiUltraLaunchPlan['sandbox'], env: NodeJS.ProcessEnv): string {
  const uid = process.getuid?.();
  const stateHome = resolveCanonicalSandboxPath(sandbox.repoHarnessHomeDir ?? repoHarnessHome(env), 'repoHarnessHomeDir', { mustExist: false });
  const parent = join(stateHome, 'pi-seats');
  const writableRoots = [sandbox.repoRoot, sandbox.tmpDir, sandbox.managedWorktreeRoot, ...(sandbox.extraWritableDirs ?? [])];
  if (writableRoots.some(path => path != null && containsPath(path, parent))) {
    throw new Error('pi_ultra_unsafe_bearer_path: The launcher credential directory must be outside the seat writable roots.');
  }
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const state = lstatSync(stateHome);
  if (!state.isDirectory() || state.uid !== uid || (state.mode & 0o022) !== 0) {
    throw new Error('pi_ultra_unsafe_state_directory: Pi seat state requires a private directory owned by the launcher user.');
  }
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (uid === undefined || !isPrivateDirectory(parent, uid)) {
    throw new Error('pi_ultra_unsafe_state_directory: Pi seat state requires a private directory owned by the launcher user.');
  }
  // The PID is part of the atomic directory creation, before any bearer can be written.
  for (const name of readdirSync(parent)) {
    const match = SEAT_DIRECTORY_NAME.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    const path = join(parent, name);
    if (pid <= 0x7fff_ffff && isPrivateDirectory(path, uid) && launcherIsGone(pid)) {
      rmSync(path, { recursive: true, force: true });
    }
  }
  return mkdtempSync(join(parent, `${SEAT_DIRECTORY_PREFIX}${process.pid}-`));
}

// Pi reads these from its agent directory and does not write them in a session. Installed npm and git
// packages and downloaded tools stay shared, so a seat start does not install them again. Credential
// stores and files that Pi writes (auth, MCP auth, models, trust) are never linked.
const SHARED_AGENT_RESOURCES: ReadonlySet<string> = new Set([
  'extensions', 'skills', 'prompts', 'themes', 'tools', 'npm', 'git', 'bin',
  'AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD', 'SYSTEM.md', 'APPEND_SYSTEM.md',
]);

/** Private paths that no seat read grant may equal, contain or lie in: credential stores, launcher state and Pi's unshared files. */
function privatePaths(native: string, homeDir: string, stateHome: string, nativeAuthFiles: readonly string[]): readonly string[] {
  // Pi names its private files. Every native entry that the seat does not share or stage counts as one.
  const unshared = existsSync(native)
    ? readdirSync(native).filter(name => !SHARED_AGENT_RESOURCES.has(name) && name !== 'sessions' && name !== 'settings.json')
    : [];
  return [...seatCredentialStores(realPathOrResolved(homeDir)), realPathOrResolved(stateHome), ...nativeAuthFiles,
    ...unshared.map(name => realPathOrResolved(join(native, name)))];
}

/** Returns the real path that the sandbox mounts, so the staged directory names the mounted path. */
function seatReadablePath(path: string, label: string, hidden: readonly string[]): string {
  const real = realPathOrResolved(path);
  if (hidden.some(entry => containsPath(real, entry) || containsPath(entry, real))) {
    throw new Error(`pi_ultra_unsafe_settings_path: ${label} ${path}, which would expose the native Pi directory or a credential store to the seat.`);
  }
  return real;
}

/** On Linux the sandbox binds `extensions` on a real directory, because `bwrap` cannot mount on a symlink. */
function scopedAgentFiles(agent: string, native: string, hidden: readonly string[], platform: string):
  { readonly resources: string[]; readonly sessions: string; readonly extensions: string | undefined } {
  let extensions: string | undefined;
  // Directory entries give the exact names, so a case-insensitive file system links each file once.
  const names = existsSync(native) ? readdirSync(native).filter(name => SHARED_AGENT_RESOURCES.has(name)) : [];
  const resources = names.flatMap(name => {
    const source = join(native, name);
    if (!existsSync(source)) return [];
    const path = seatReadablePath(source, 'The Pi agent directory links', hidden);
    if (platform === 'linux' && name === 'extensions') {
      mkdirSync(join(agent, name), { mode: 0o700 });
      extensions = path;
    } else {
      symlinkSync(path, join(agent, name));
    }
    return [path];
  });
  const nativeSessions = join(native, 'sessions');
  const sessions = existsSync(nativeSessions) ? realpathSync(nativeSessions) : nativeSessions;
  symlinkSync(sessions, join(agent, 'sessions'));
  return { resources, sessions, extensions };
}

const SETTINGS_RESOURCE_KEYS = ['extensions', 'skills', 'prompts', 'themes'] as const;

/**
 * Pi resolves a relative path in its settings against the agent directory: a local package source
 * (`resolvePathFromBase`) and a plain entry of the top-level resource arrays (`resolveLocalEntries`).
 * The staged directory therefore gets its own settings. Pi lists each package against the native
 * directory, and a package outside the linked npm and git roots gets the real path that the sandbox
 * mounts. So does a plain array entry outside the linked entries that stays relative after Pi's
 * normalization (trim, `~`, `file://`) and resolves against the native directory. Patterns match
 * paths relative to the agent directory, so a relative pattern that leaves it cannot keep its meaning.
 */
async function stageSettings(agent: string, native: string, hidden: readonly string[],
  listPackages: () => Promise<string>): Promise<readonly string[]> {
  const nativeSettings = join(native, 'settings.json');
  if (!existsSync(nativeSettings)) return [];
  const text = readFileSync(nativeSettings, 'utf8');
  const settings = parseJsonText(text, nativeSettings) as Record<string, unknown> | null;
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    writeFileSync(join(agent, 'settings.json'), text, { flag: 'wx', mode: 0o400 });
    return [];
  }
  const grants: string[] = [];
  const grant = (path: string): string => {
    const real = seatReadablePath(path, 'The Pi settings name', [native, ...hidden]);
    grants.push(real);
    return real;
  };
  const staged: Record<string, unknown> = { ...settings };
  let changed = false;
  const packages = settings.packages;
  if (Array.isArray(packages) && packages.length > 0) {
    let listed;
    try {
      listed = piUserPackages(await listPackages());
    } catch {
      throw new Error('pi_ultra_package_list_failed: Pi could not list the user packages of this host.');
    }
    const managed = ['npm', 'git'].map(name => realPathOrResolved(join(native, name)));
    const pinned = new Map(listed.flatMap(({ source, path }) =>
      path === null || managed.some(root => containsPath(root, realPathOrResolved(path))) ? [] : [[source, path] as const]));
    const pin = (entry: unknown): unknown => {
      const source = typeof entry === 'string' ? entry
        : entry !== null && typeof entry === 'object' ? (entry as { source?: unknown }).source : undefined;
      const path = typeof source === 'string' ? pinned.get(source) : undefined;
      if (path === undefined) return entry;
      const real = grant(path);
      return typeof entry === 'string' ? real : { ...(entry as object), source: real };
    };
    staged.packages = packages.map(pin);
    changed = true;
  }
  for (const key of SETTINGS_RESOURCE_KEYS) {
    const entries = settings[key];
    if (!Array.isArray(entries)) continue;
    staged[key] = entries.map(entry => {
      if (typeof entry !== 'string') return entry;
      const pattern = /^[!+-]/u.test(entry);
      const path = (pattern ? entry.slice(1) : entry).trim();
      if (path === '~' || path.startsWith('~/') || path.startsWith('file://') || isAbsolute(path)) return entry;
      if (pattern || /[*?]/u.test(path)) {
        if (path.split(/[\\/]/u).includes('..')) {
          throw new Error(`pi_ultra_unsafe_settings_path: The Pi settings ${key} pattern ${entry} leaves the agent directory, so it cannot match in the staged one.`);
        }
        return entry;
      }
      const resolved = resolve(native, path);
      const [first] = relative(native, resolved).split(sep);
      if (first !== undefined && first !== '..' && SHARED_AGENT_RESOURCES.has(first) && existsSync(join(agent, first))) return entry;
      changed = true;
      return grant(resolved);
    });
  }
  writeFileSync(join(agent, 'settings.json'), changed ? `${JSON.stringify(staged, null, 2)}\n` : text, { flag: 'wx', mode: 0o400 });
  return grants;
}

/** The host process owns token renewal and never runs inside the seat's OS wrapper. */
export async function runPiUltraSeat(plan: PiUltraLaunchPlan, argv: readonly string[], env: NodeJS.ProcessEnv = process.env,
  { waitForRefresh = (signal, delayMs) => wait(delayMs, undefined, { signal }), startSeat = spawn, now = () => performance.now() }: {
    readonly waitForRefresh?: (signal: AbortSignal, delayMs: number) => Promise<void>;
    readonly startSeat?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
    readonly now?: () => number;
  } = {},
): Promise<number> {
  const { sandbox, piIndex } = plan;
  if (plan.requiresZaiEnvAuth && !hasInheritedZaiKey(env)) {
    throw new Error(`pi_ultra_fleet_unsupported: ${SEAT_POOL_REASONS.pi_ultra_fleet_unsupported}.`);
  }
  const executable = argv[piIndex];
  if (executable === undefined || (executable !== 'pi' && (!isAbsolute(executable) || basename(executable) !== 'pi'))
    || argv[piIndex + 1] !== '--provider' || argv[piIndex + 2] !== PI_GOOGLE_AI_ULTRA_PROVIDER) {
    throw new Error('pi_ultra_invalid_seat_argv');
  }
  const options = { failOnRefusal: true, requireDirectLaunch: true };
  const pi = executable === 'pi' ? resolvePiPathTarget(env, options) : resolvePiLaunchTarget(executable, env, options);
  if (pi === null || pi.launchError !== null) throw new Error('pi_ultra_executable_unavailable');
  const lifecycle = new AbortController();
  let child: ChildProcess | undefined;
  let rotationDone: Promise<void> | undefined;
  let tokenSeq = 0;
  const stop = () => {
    lifecycle.abort();
    child?.kill('SIGTERM');
  };
  const root = prepareSeatDirectory(sandbox, env);
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    const native = existsSync(plan.agentDirectory)
      ? realpathSync(plan.agentDirectory)
      : resolveCanonicalSandboxPath(plan.agentDirectory, 'agentDirectory', { mustExist: false });
    const authPath = join(native, 'auth.json');
    const resolveNativeAuthFiles = (): string[] => [authPath, ...(existsSync(authPath) ? [realpathSync(authPath)] : [])];
    const preAuthFiles = resolveNativeAuthFiles();
    const { agent, bearerDirectory, bearerPath } = stagedPiUltraPaths(root);
    mkdirSync(agent, { mode: 0o700 });
    mkdirSync(bearerDirectory, { mode: 0o700 });
    const pending = join(bearerDirectory, 'pending');
    mkdirSync(pending, { mode: 0o700 });
    const hidden = privatePaths(native, sandbox.homeDir, dirname(dirname(root)), preAuthFiles);
    const { resources, sessions, extensions } = scopedAgentFiles(agent, native, hidden, sandbox.platform ?? process.platform);
    const settingsGrants = await stageSettings(agent, native, hidden,
      () => runPiAsync(['list'], { ...env, PI_CODING_AGENT_DIR: native, PI_OFFLINE: '1' },
        { target: pi, cwd: native, timeoutMs: 30_000, maxBuffer: 256 * 1024, signal: lifecycle.signal }));
    writeFileSync(join(agent, 'auth.json'), '{}\n', { flag: 'wx', mode: 0o400 });
    // Pi resolves a configured provider's !command key for each request, including after rotation.
    const provider = { apiKey: `!/bin/cat ${shellQuote(bearerPath)}`, authHeader: true };
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { [PI_GOOGLE_AI_ULTRA_PROVIDER]: provider } }), { flag: 'wx', mode: 0o400 });

    const refresh = async () => {
      // Pi guarantees at least this lifetime when it returns. The start time is a conservative bound.
      const validUntil = now() + MINIMUM_TOKEN_LIFETIME_MS;
      let token: string;
      try {
        token = await runPiAsync(['auth', 'print-bearer-token', '--provider', PI_GOOGLE_AI_ULTRA_PROVIDER, '--min-expiry', `${MINIMUM_TOKEN_LIFETIME_MS / 60_000}m`],
          { ...env, PI_CODING_AGENT_DIR: native }, { target: pi, timeoutMs: 30_000, maxBuffer: 16 * 1024, signal: lifecycle.signal });
      } catch {
        throw new PiUltraRefreshError('pi_ultra_refresh_failed: Pi could not obtain a fresh access token outside the seat. Check the Google AI Ultra sign-in on this host.');
      }
      if (lifecycle.signal.aborted) return validUntil;
      if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) throw new PiUltraRefreshError('pi_ultra_invalid_bearer');
      const next = join(pending, `${PI_SEAT_BEARER_FILE}.${++tokenSeq}`);
      try {
        writeFileSync(next, token, { flag: 'wx', mode: 0o600 });
        renameSync(next, bearerPath);
      } catch (error) {
        rmSync(next, { force: true });
        throw error;
      }
      return validUntil;
    };
    let validUntil = await refresh();
    if (lifecycle.signal.aborted) return 1;
    const nativeAuthFiles = [...new Set([...preAuthFiles, ...resolveNativeAuthFiles()])];
    const wrapper = prepareSeatSandboxWrapper({ ...sandbox, env, host: 'pi', hostConfigDir: agent, dryRun: false,
      policyDir: join(root, 'policy'), policyFileName: undefined, sandboxExecBin: undefined, bwrapBin: undefined,
      extraWritableDirs: [...(sandbox.extraWritableDirs ?? []), sessions],
      extraReadOnlyPaths: [...(sandbox.extraReadOnlyPaths ?? []), ...resources, ...settingsGrants],
      piCredentials: { bearerDirectory, nativeAuthFiles, nativeExtensionsDirectory: extensions },
    });
    const inner = [...argv.slice(0, piIndex), ...wrapper.sandboxEnv, `PI_CODING_AGENT_DIR=${agent}`,
      `${NATIVE_PI_AGENT_DIR_ENV}=${native}`, pi.command, ...pi.args, ...argv.slice(piIndex + 1)];
    const [command, ...args] = wrapper.wrapArgv(inner);
    const mailboxKey = seatMailboxKey();
    child = startSeat(command!, args, { env: mailboxKey === null ? wrapper.env : { ...wrapper.env, [SEAT_MAILBOX_KEY_ENV]: mailboxKey }, stdio: 'inherit' });
    const exit = new Promise<number>((resolve, reject) => {
      child!.once('exit', code => resolve(code ?? 1));
      child!.once('error', () => reject(new Error('pi_ultra_seat_start_failed')));
    });
    const rotation = async () => {
      let delay = REFRESH_INTERVAL_MS;
      let retryDelay = REFRESH_RETRY_INITIAL_MS;
      while (!lifecycle.signal.aborted) {
        const deadline = validUntil - TOKEN_LIFETIME_FLOOR_MS;
        await waitForRefresh(lifecycle.signal, Math.max(0, Math.min(delay, deadline - now())));
        if (lifecycle.signal.aborted) break;
        try {
          validUntil = await refresh();
          delay = REFRESH_INTERVAL_MS;
          retryDelay = REFRESH_RETRY_INITIAL_MS;
        } catch (error) {
          if (!(error instanceof PiUltraRefreshError)) throw error;
          if (now() >= deadline) {
            throw new PiUltraRefreshError('pi_ultra_refresh_window_closed: Pi could not renew the seat access token before its remaining lifetime fell below one minute. Check the Google AI Ultra sign-in on this host.');
          }
          delay = retryDelay;
          retryDelay = Math.min(REFRESH_RETRY_LIMIT_MS, retryDelay * 2);
        }
      }
    };
    rotationDone = rotation();
    return await Promise.race([exit, rotationDone.then(() => exit, error => {
      if (lifecycle.signal.aborted) return exit;
      throw error;
    })]);
  } finally {
    lifecycle.abort();
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rotationDone?.catch(() => {});
    for (const signal of signals) process.off(signal, stop);
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  takeSeatMailboxKey(process.env);
  try {
    process.exitCode = await runPiUltraSeat(JSON.parse(process.argv[2]!) as PiUltraLaunchPlan, process.argv.slice(3));
  } catch (error) {
    // A process error can carry the token command's private stdout and stderr.
    const message = error instanceof Error ? error.message : '';
    process.stderr.write(`${message.startsWith('pi_ultra_') ? message : 'pi_ultra_launch_failed: Could not prepare the access-only Pi seat.'}\n`);
    process.exitCode = 1;
  }
}
