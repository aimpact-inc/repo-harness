import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { parseJsonText } from '../core/evidence/file-syntax';
import { piVersionSupported, type PiCapability, type PiHostUnavailableCode } from '../pi/compat';
import { resolvePiLaunchTarget, resolvePiPathTarget, type PiResolutionOptions } from './pi-executable';
import type { WindowsLaunchTarget } from './process-windows-launcher.mjs';

export interface InstalledPi { version: string; state: PiCapability['state']; code?: PiHostUnavailableCode }

/** The package root of the PATH installation's own SDK. */
function piPackageRoot(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): string {
  const target = resolvePiLaunchTarget(executable, env, {
    ...options,
    failOnRefusal: true,
    requireDirectLaunch: true,
  });
  if (target === null) throw new Error('Pi package root unavailable');
  if (target.packageRoot !== null) return target.packageRoot;
  let root = dirname(realpathSync(target.entryPath));
  while (true) {
    const manifest = join(root, 'package.json');
    if (existsSync(manifest) && (parseJsonText(readFileSync(manifest, 'utf8'), manifest) as { name?: unknown }).name === '@earendil-works/pi-coding-agent') return root;
    const parent = dirname(root);
    if (parent === root) throw new Error('Pi package root unavailable');
    root = parent;
  }
}

export class PiProbeTimeoutError extends Error {
  constructor(elapsedMs: number) {
    super(`PI_HOST_PROBE_TIMEOUT: Pi SDK probe timed out after ${elapsedMs} ms`);
  }
}

/** Run one Bun child that loads the PATH installation's SDK. Throws when the child cannot run. */
function runPiChild<T>(name: string, args: readonly string[], env: NodeJS.ProcessEnv): T {
  if (!process.versions.bun) throw new Error('PI_CAPABILITY_PROBE_REQUIRES_BUN');
  const child = fileURLToPath(new URL(name, import.meta.url));
  const start = performance.now();
  const result = spawnSync(process.execPath, [child, ...args],
    { cwd: env.HOME ?? env.USERPROFILE, env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new PiProbeTimeoutError(Math.round(performance.now() - start));
  }
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || 'Pi SDK probe failed');
  return JSON.parse(result.stdout) as T;
}

/** Load the PATH installation's own SDK metadata in a Bun child. Throws when the probe cannot run. */
export function probeInstalledPi(
  executable: string,
  env: NodeJS.ProcessEnv,
  options?: PiResolutionOptions,
): InstalledPi {
  return runPiChild<InstalledPi>('./pi-capability-child.ts', [piPackageRoot(executable, env, options)], env);
}

export interface PiModelIdentity { readonly provider: string; readonly model: string }

/**
 * The provider and model that the PATH pi selects for `--model <reference>`
 * in the review agent directory, from pi's own resolver. The child runs
 * offline with an empty credential store.
 */
export function resolvePiModel(
  executable: string,
  agentDirectory: string,
  reference: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): PiModelIdentity {
  let result: { provider?: unknown; model?: unknown; error?: unknown };
  try {
    result = runPiChild('./pi-model-child.ts', [piPackageRoot(executable, env, options), agentDirectory, reference],
      { ...env, PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: '1' });
  } catch (error) { throw new Error(`review_pi_model_unresolved: ${(error as Error).message}`); }
  if (typeof result.provider !== 'string' || typeof result.model !== 'string') {
    throw new Error(`review_pi_model_unresolved: ${typeof result.error === 'string' ? result.error : 'no model'}`);
  }
  return { provider: result.provider, model: result.model };
}

/** Pi-only review launch gate. Returns a fixed blocking code, or null when the PATH Pi meets MIN_PI_VERSION. */
export function piReviewLaunchBlocker(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): 'PI_HOST_UNSUPPORTED_VERSION' | 'PI_HOST_PROBE_FAILED' | null {
  let version: string;
  try { version = probeInstalledPi(executable, env, options).version; } catch { return 'PI_HOST_PROBE_FAILED'; }
  return piVersionSupported(version) ? null : 'PI_HOST_UNSUPPORTED_VERSION';
}

function cleanPiEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) clean[key] = value;
  }
  clean.NO_COLOR = '1';
  clean.FORCE_COLOR = '0';
  return clean;
}

const execFileAsync = promisify(execFile);

/** A native-store sign-in is insufficient when Pi will run with an isolated credential store. */
export function hasInheritedZaiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ZAI_API_KEY?.trim());
}

export interface RunPiAsyncOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly target?: WindowsLaunchTarget;
  readonly resolution?: PiResolutionOptions;
  readonly signal?: AbortSignal;
}

/** Run `pi` asynchronously through the shared Windows launch target and sanitized Pi environment. */
export async function runPiAsync(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: RunPiAsyncOptions,
): Promise<string> {
  const target = options?.target ?? resolvePiPathTarget(env, {
    ...options?.resolution,
    failOnRefusal: true,
    requireDirectLaunch: true,
  });
  if (target === null) throw new Error('pi not found on PATH');
  if (target.launchError !== null) throw new Error(target.launchError);
  options?.signal?.throwIfAborted();
  const execution = execFileAsync(target.command, [...target.args, ...args], {
    cwd: options?.cwd ?? env.HOME ?? env.USERPROFILE,
    env: cleanPiEnv(env),
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 10_000,
    killSignal: 'SIGKILL',
    maxBuffer: options?.maxBuffer ?? 64 * 1024,
    windowsHide: true,
    signal: options?.signal,
  });
  const closed = options?.signal === undefined ? undefined
    : new Promise<void>(resolve => execution.child.once('close', () => resolve()));
  try {
    const { stdout } = await execution;
    return stripVTControlCharacters(stdout).trim();
  } finally {
    await closed;
  }
}

/** Package commands run at HOME so project settings cannot supply ownership. */
export function runPi(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): string {
  const target = resolvePiPathTarget(env, {
    ...options,
    failOnRefusal: true,
    requireDirectLaunch: true,
  });
  if (target === null) throw new Error('pi not found on PATH');
  const result = spawnSync(target.command, [...target.args, ...args], {
    cwd: env.HOME ?? env.USERPROFILE, env: cleanPiEnv(env),
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) throw new Error(`pi ${args.join(' ')} failed: ${result.error?.message || result.stderr.trim() || `exit ${result.status}`}`);
  return stripVTControlCharacters(result.stdout).trim();
}

/** Confirm provider authentication through Pi's own offline auth check without reading credential files or requesting secrets. */
export function piProviderAuthStatus(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): 'available' | 'signed_out' | 'unknown' {
  try {
    const target = resolvePiPathTarget(env, {
      ...options,
      failOnRefusal: true,
      requireDirectLaunch: true,
    });
    if (target === null) return 'unknown';
    const result = spawnSync(target.command, [...target.args, 'auth', 'check', '--provider', provider, '--json', '--no-refresh'], {
      cwd: env.HOME ?? env.USERPROFILE,
      env: cleanPiEnv(env),
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 256 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) return 'unknown';
    const stdout = stripVTControlCharacters(result.stdout ?? '').trim();
    if (stdout === '') return 'unknown';
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const record = parsed as { status?: unknown; provider?: unknown };
    if (record.provider !== provider) return 'unknown';
    if (result.status === 0 && record.status === 'ready') return 'available';
    if (result.status === 1 && record.status === 'not_ready') return 'signed_out';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface PiUserPackage {
  readonly source: string;
  /** The path where Pi resolved the installed package; null when Pi lists none. */
  readonly path: string | null;
}

/** Pi list prints sources at two spaces and installed paths at four. */
export function piUserPackages(output: string): readonly PiUserPackage[] {
  if (output === 'No packages installed.') return [];
  const lines = output.split(/\r?\n/);
  const start = lines.lastIndexOf('User packages:');
  if (start < 0) {
    if (lines.includes('Project packages:')) return [];
    throw new Error('PI_PACKAGE_LIST_INVALID');
  }
  const nextHeader = lines.findIndex((line, index) => index > start && (line === 'User packages:' || line === 'Project packages:'));
  const packages: { source: string; path: string | null }[] = [];
  for (const line of lines.slice(start + 1, nextHeader < 0 ? undefined : nextHeader)) {
    if (/^  \S/.test(line)) packages.push({ source: line.slice(2).replace(/ \(filtered\)$/, ''), path: null });
    else if (/^    \S/.test(line) && packages.at(-1)?.path === null) packages.at(-1)!.path = line.slice(4);
  }
  return packages;
}

export function piUserPackageSources(output: string): readonly string[] {
  return piUserPackages(output).map(entry => entry.source);
}
