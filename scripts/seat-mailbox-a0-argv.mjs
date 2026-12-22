import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const RUNTIMES = ['claude', 'codex', 'pi', 'agy'];
const runtime = process.argv[2];
const options = process.argv.slice(3);
if (process.platform !== 'darwin' || !RUNTIMES.includes(runtime)) {
  throw new Error('This probe requires macOS and one of claude, codex, pi or agy.');
}
if (options.length > 0 && !(runtime === 'claude' && options.length === 1 && options[0] === '--startup')) {
  throw new Error('Usage: seat-mailbox-a0-argv.mjs <claude|codex|pi|agy> [--startup for claude]');
}
const claudeStartup = runtime === 'claude' && options[0] === '--startup';

// Use the installed rh's matching config reader and sandbox builder as one unit.
const rh = Bun.which('rh');
if (rh === null) throw new Error('Cannot find rh on PATH.');
const entry = realpathSync(rh);
if (!entry.endsWith('/src/cli/index.ts')) throw new Error('This probe requires a source-installed rh CLI.');
const source = dirname(dirname(entry));
const load = path => import(pathToFileURL(join(source, path)).href);
const { effectiveSeatLaunch } = await load('cli/commands/seats-launch.ts');
const { configuredSeats } = await load('cli/commands/seats-runtime.ts');
const { effectiveSeatConfig, seatAccount, seatAccountQuotas } = await load('core/board/seats-dispatch/seat-routing.ts');
const { readQuotaCache } = await load('effects/board/seats-dispatch/quota-cache.ts');
const { resolveGitCommonDirectory } = await load('effects/git/common-directory.ts');
const { repoHarnessHome } = await load('effects/repo-harness-home.ts');
const { repoCheckoutProbeEnv } = await load('effects/repo-registry.ts');
const {
  discoverOptionalHostWritableDirs,
  prepareSeatSandboxWrapper,
  repoHarnessSandboxWritableDirs,
  resolveCanonicalSandboxPath,
  resolveHostConfigDirOverride,
} = await load('effects/runtime/seat-sandbox.ts');

const env = process.env;
const cwd = process.cwd();
// Live quota collection can start agy even for a Codex or Pi argv request.
const configuration = configuredSeats(env, []);
const seat = Object.keys(configuration.seats.workers).find(id => configuration.seats.workers[id].runtime === runtime);
if (seat === undefined) throw new Error(`No worker seat runs on ${runtime}.`);
const report = readQuotaCache(env);
const routing = configuration.seats.routing;
let accounts = report?.accounts ?? [];
if (claudeStartup) {
  const { readClaudeQuota } = await load('effects/board/quota.ts');
  const { buildQuotaReport } = await load('core/board/seats-dispatch/quota.ts');
  accounts = buildQuotaReport([readClaudeQuota(env)], Date.now(), routing.exhausted_at_or_above_used).accounts;
}
const quota = seatAccountQuotas(accounts, routing);
const configured = effectiveSeatConfig(seat, configuration.seats, quota, configuration.overrides);
if (configured === null) throw new Error(`The ${seat} seat is not configured.`);

if (runtime === 'codex' || runtime === 'pi' || claudeStartup) {
  const { launch } = await effectiveSeatLaunch(seat, {}, env, cwd, {
    preflight: { probes: [], quota },
    providerUnavailable: message => new Error(message),
  });
  console.log(JSON.stringify({ seat, runtime: launch.runtime, source: 'seat_argv', argv: launch.argv }));
} else {
  // These arguments mirror the macOS worker branch in seats-launch.ts.
  const host = runtime === 'agy' ? 'antigravity' : runtime;
  const editScope = configured.tools.includes('edit') ? 'workspace' : 'tmp_only';
  const homeDir = resolveCanonicalSandboxPath(env.HOME || homedir(), 'homeDir');
  const tmpDir = resolveCanonicalSandboxPath(env.TMPDIR || tmpdir(), 'tmpDir');
  const repoHarnessHomeDir = repoHarnessHome(env);
  const gitCommonDir = resolveGitCommonDirectory(cwd, undefined, undefined, repoCheckoutProbeEnv(env));
  const wrapper = prepareSeatSandboxWrapper({
    host, editScope, homeDir, tmpDir, repoRoot: cwd, repoHarnessHomeDir, env,
    hostConfigDir: resolveHostConfigDirOverride(host, homeDir, env),
    managedWorktreeRoot: editScope === 'workspace' ? env.REPO_HARNESS_WORKTREE_ROOT || realpathSync('/tmp') : null,
    extraWritableDirs: [
      ...repoHarnessSandboxWritableDirs(repoHarnessHomeDir),
      ...discoverOptionalHostWritableDirs(host, homeDir),
      ...(editScope === 'workspace' ? [gitCommonDir] : []),
    ],
    extraProtectedWriteDirs: editScope === 'workspace' ? undefined : [gitCommonDir],
  });
  const account = report?.accounts.find(item => item.account === seatAccount(configured));
  console.log(JSON.stringify({
    seat, runtime, source: 'worker_profile', edit_scope: editScope,
    quota_read_at: report?.read_at ?? null,
    quota_account: account?.account ?? null,
    quota_state: account?.state ?? 'unknown',
    exhausted_windows: account?.windows.filter(window => window.state === 'exhausted')
      .map(({ window, resets_at }) => ({ window, resets_at })) ?? [],
    argv: wrapper.wrapArgv(['/usr/bin/env', '-i', ...wrapper.sandboxEnv]),
  }));
}
