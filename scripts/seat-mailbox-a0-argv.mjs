import { realpathSync } from 'node:fs';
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

// Use the installed rh's matching config reader and seat launcher as one unit.
const rh = Bun.which('rh');
if (rh === null) throw new Error('Cannot find rh on PATH.');
const entry = realpathSync(rh);
if (!entry.endsWith('/src/cli/index.ts')) throw new Error('This probe requires a source-installed rh CLI.');
const source = dirname(dirname(entry));
const load = path => import(pathToFileURL(join(source, path)).href);
const { effectiveSeatLaunch } = await load('cli/commands/seats-launch.ts');
const { configuredSeats } = await load('cli/commands/seats-runtime.ts');
const { effectiveSeatConfig, seatAccountQuotas } = await load('core/board/seats-dispatch/seat-routing.ts');
const { readQuotaCache } = await load('effects/board/seats-dispatch/quota-cache.ts');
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

const { launch } = await effectiveSeatLaunch(seat, {}, env, cwd, {
  preflight: { probes: [], quota },
  providerUnavailable: message => new Error(message),
});
console.log(JSON.stringify({ seat, runtime: launch.runtime, source: 'seat_argv', argv: launch.argv }));
