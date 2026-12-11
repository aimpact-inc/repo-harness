import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../core/board/google-ai-ultra-models';
import { PI_SEAT_BEARER_FILE } from '../../../core/security/seat-sandbox';
import { shellQuote } from '../../../core/shell-quote';
import { resolvePiLaunchTarget, resolvePiPathTarget } from '../../pi-executable';
import { runPiAsync } from '../../pi-host-probe';
import { prepareSeatSandboxWrapper, type PrepareSeatSandboxWrapperInput } from '../../runtime/seat-sandbox';

const REFRESH_INTERVAL_MS = 5 * 60_000;
const MINIMUM_TOKEN_LIFETIME = '15m';

export interface PiUltraLaunchPlan {
  readonly sandbox: Omit<PrepareSeatSandboxWrapperInput, 'env'>;
  readonly agentDirectory: string;
  readonly piIndex: number;
}

export function piUltraLaunchArgv(plan: PiUltraLaunchPlan, argv: readonly string[]): readonly string[] {
  return [process.execPath, fileURLToPath(import.meta.url), JSON.stringify(plan), ...argv];
}

function containsPath(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return fromParent !== '..' && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent);
}

function scopedAgentFiles(agent: string, native: string): { readonly resources: string[]; readonly sessions: string } {
  const resources = ['settings.json', 'extensions', 'skills', 'prompts', 'themes', 'tools'].flatMap(name => {
    const source = join(native, name);
    if (!existsSync(source)) return [];
    const path = realpathSync(source);
    symlinkSync(path, join(agent, name));
    return [path];
  });
  const nativeSessions = join(native, 'sessions');
  const sessions = existsSync(nativeSessions) ? realpathSync(nativeSessions) : nativeSessions;
  symlinkSync(sessions, join(agent, 'sessions'));
  return { resources, sessions };
}

/** The host process owns token renewal and never runs inside the seat's OS wrapper. */
export async function runPiUltraSeat(plan: PiUltraLaunchPlan, argv: readonly string[], env: NodeJS.ProcessEnv = process.env,
  { waitForRefresh = (signal: AbortSignal) => wait(REFRESH_INTERVAL_MS, undefined, { signal }), startSeat = spawn }: {
    readonly waitForRefresh?: (signal: AbortSignal) => Promise<void>;
    readonly startSeat?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  } = {},
): Promise<number> {
  const { sandbox, piIndex } = plan;
  const executable = argv[piIndex];
  if (executable === undefined || (executable !== 'pi' && (!isAbsolute(executable) || basename(executable) !== 'pi'))
    || argv[piIndex + 1] !== '--provider' || argv[piIndex + 2] !== PI_GOOGLE_AI_ULTRA_PROVIDER) {
    throw new Error('pi_ultra_invalid_seat_argv');
  }
  const options = { failOnRefusal: true, requireDirectLaunch: true };
  const pi = executable === 'pi' ? resolvePiPathTarget(env, options) : resolvePiLaunchTarget(executable, env, options);
  if (pi === null || pi.launchError !== null) throw new Error('pi_ultra_executable_unavailable');
  const native = realpathSync(plan.agentDirectory);
  const authPath = join(native, 'auth.json');
  const nativeAuthFiles = [...new Set([authPath, realpathSync(authPath)])];
  const lifecycle = new AbortController();
  let child: ChildProcess | undefined;
  const stop = () => {
    lifecycle.abort();
    child?.kill('SIGTERM');
  };
  const root = mkdtempSync(join(sandbox.homeDir, '.rh-pi-seat-'));
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    const writableRoots = [sandbox.repoRoot, sandbox.tmpDir, sandbox.managedWorktreeRoot, ...(sandbox.extraWritableDirs ?? [])];
    if (writableRoots.some(path => path != null && containsPath(path, root))) {
      throw new Error('pi_ultra_unsafe_bearer_path: The launcher credential directory must be outside the seat writable roots.');
    }
    const agent = join(root, 'agent');
    const bearerDirectory = join(root, 'bearer');
    mkdirSync(agent, { mode: 0o700 });
    mkdirSync(bearerDirectory, { mode: 0o700 });
    const pending = join(bearerDirectory, 'pending');
    mkdirSync(pending, { mode: 0o700 });
    const bearerPath = join(bearerDirectory, PI_SEAT_BEARER_FILE);
    const { resources, sessions } = scopedAgentFiles(agent, native);
    writeFileSync(join(agent, 'auth.json'), '{}\n', { flag: 'wx', mode: 0o400 });
    // Pi resolves a configured provider's !command key for each request, including after rotation.
    const provider = { apiKey: `!/bin/cat ${shellQuote(bearerPath)}`, authHeader: true };
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { [PI_GOOGLE_AI_ULTRA_PROVIDER]: provider } }), { flag: 'wx', mode: 0o400 });

    const refresh = async () => {
      let token: string;
      try {
        token = await runPiAsync(['auth', 'print-bearer-token', '--provider', PI_GOOGLE_AI_ULTRA_PROVIDER, '--min-expiry', MINIMUM_TOKEN_LIFETIME],
          { ...env, PI_CODING_AGENT_DIR: native }, { target: pi, timeoutMs: 30_000, maxBuffer: 16 * 1024 });
      } catch {
        throw new Error('pi_ultra_refresh_failed: Pi could not obtain a fresh access token outside the seat. Check the Google AI Ultra sign-in on this host.');
      }
      if (lifecycle.signal.aborted) return;
      if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) throw new Error('pi_ultra_invalid_bearer');
      const next = join(pending, PI_SEAT_BEARER_FILE);
      writeFileSync(next, token, { flag: 'wx', mode: 0o600 });
      renameSync(next, bearerPath);
    };
    await refresh();
    if (lifecycle.signal.aborted) return 1;
    const wrapper = prepareSeatSandboxWrapper({ ...sandbox, env, host: 'pi', hostConfigDir: agent, dryRun: false,
      policyDir: join(root, 'policy'), policyFileName: undefined, sandboxExecBin: undefined, bwrapBin: undefined,
      extraWritableDirs: [...(sandbox.extraWritableDirs ?? []), sessions],
      extraReadOnlyPaths: [...(sandbox.extraReadOnlyPaths ?? []), ...resources],
      piCredentials: { bearerDirectory, nativeAuthFiles },
    });
    const inner = [...argv.slice(0, piIndex), ...wrapper.sandboxEnv, `PI_CODING_AGENT_DIR=${agent}`, pi.command, ...pi.args, ...argv.slice(piIndex + 1)];
    const [command, ...args] = wrapper.wrapArgv(inner);
    child = startSeat(command!, args, { env: wrapper.env, stdio: 'inherit' });
    const exit = new Promise<number>((resolve, reject) => {
      child!.once('exit', code => resolve(code ?? 1));
      child!.once('error', () => reject(new Error('pi_ultra_seat_start_failed')));
    });
    const rotation = async () => {
      while (!lifecycle.signal.aborted) {
        await waitForRefresh(lifecycle.signal);
        if (!lifecycle.signal.aborted) await refresh();
      }
      return exit;
    };
    return await Promise.race([exit, rotation().catch(error => {
      if (lifecycle.signal.aborted) return exit;
      throw error;
    })]);
  } finally {
    lifecycle.abort();
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const signal of signals) process.off(signal, stop);
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runPiUltraSeat(JSON.parse(process.argv[2]!) as PiUltraLaunchPlan, process.argv.slice(3));
  } catch (error) {
    // A process error can carry the token command's private stdout and stderr.
    const message = error instanceof Error ? error.message : '';
    process.stderr.write(`${message.startsWith('pi_ultra_') ? message : 'pi_ultra_launch_failed: Could not prepare the access-only Pi seat.'}\n`);
    process.exitCode = 1;
  }
}
