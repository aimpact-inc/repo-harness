import { classifyQuotaReading, QUOTA_CACHE_TTL_MS, QUOTA_STALE_MS, quotaReadingFromReport, type QuotaAccount, type QuotaAccountReport } from '../../core/board/seats-dispatch/quota';
import { decodeMachinesReport, type MachinesReport } from '../../core/operator/machines';
import { HC_MACHINE_NAME } from '../../core/terminal/herdr-machine-state';
import type { MachineLoad } from '../../core/terminal/machine-load';
import { containsSecret } from '../../core/security/secret-patterns';
import { readClaudeQuota, readGoogleAiUltraQuota } from '../board/quota';
import { quotaProviderKey, readQuotaCache, reusableCachedEntry } from '../board/seats-dispatch/quota-cache';
import { createMachinesReader } from './machines';

const ACCOUNTS = ['claude', 'chatgpt', 'agy_gemini', 'agy_other', 'google_ai_ultra', 'gemini_app'] as const;
const SOURCES: Record<QuotaAccount, readonly string[]> = {
  claude: ['claude_capture_file'], chatgpt: ['codex_app_server', 'magpie_quota'],
  agy_gemini: ['agy_usage'], agy_other: ['agy_usage'], google_ai_ultra: ['operator_mark'], gemini_app: [],
};
const time = (value: string | null, now: number): number | null => {
  const observed = value === null ? NaN : Date.parse(value);
  return Number.isFinite(observed) && observed <= now ? observed : null;
};
const instant = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();
const machineInstant = (value: string): string | null => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? instant(ms) : null;
};

function allowance(account: QuotaAccount, report: QuotaAccountReport | null, now: number) {
  // A native reading is account-level, never evidence of a distinct pool per machine.
  const observed = report ? time(report.observed_at, now) : null;
  const unknown = { account, observation: 'unknown' as const, source: null, observed_at: null, windows: [] };
  if (!report || report.account !== account || !SOURCES[account].includes(report.source) || observed === null) return unknown;
  const marked = account === 'google_ai_ultra' && report.source === 'operator_mark';
  if (!marked && now - observed > QUOTA_STALE_MS) return unknown;
  const windows = report.windows.slice(0, 8).flatMap(window => {
    const reset = window.resets_at === null ? null : Date.parse(window.resets_at);
    if (window.state === 'absent' || window.state === 'unknown' || window.used_percent === null
      || window.used_percent < 0 || window.used_percent > 100 || window.window_minutes === null
      || window.window_minutes <= 0 || (reset !== null && (!Number.isFinite(reset) || reset <= now))) return [];
    return [{ window_minutes: window.window_minutes, remaining_percent: marked ? null : 100 - window.used_percent,
      resets_at: instant(reset) }];
  });
  const providerLimit = account === 'chatgpt' && report.codex?.rate_limit_reached_type != null;
  if (!windows.length && !providerLimit) return unknown;
  return { account, observation: marked ? 'operator_marked_exhausted' as const : 'observed' as const,
    source: report.source, observed_at: instant(observed), windows, provider_limit_reported: providerLimit };
}

/** Only the existing native capture/explicit owner mark and profile-bound quota cache.
 * No provider probe, account API, cache refresh, or estimate of spendable tokens. */
export function readPmAllowances(env: NodeJS.ProcessEnv, now: number) {
  const cache = readQuotaCache(env);
  return ACCOUNTS.map(account => {
    try {
      const reading = account === 'claude' ? readClaudeQuota(env)
        : account === 'google_ai_ultra' ? readGoogleAiUltraQuota(env, now) : null;
      const hit = reading === null ? reusableCachedEntry(cache, account, quotaProviderKey(account, env), now, QUOTA_CACHE_TTL_MS) : null;
      const report = reading !== null ? classifyQuotaReading(reading, now)
        : hit !== null ? classifyQuotaReading(quotaReadingFromReport(hit.report), now) : null;
      return allowance(account, report, now);
    } catch { return allowance(account, null, now); }
  });
}

function load(reading: MachineLoad) {
  return { cores: reading.cores, cpu_percent: reading.cpu_percent,
    memory_free_bytes: reading.memory === null ? null : reading.memory.total_bytes - reading.memory.used_bytes,
    disk_free_bytes: reading.disk === null ? null : reading.disk.total_bytes - reading.disk.used_bytes };
}

export function projectPmMachines(raw: MachinesReport) {
  const report = decodeMachinesReport(raw);
  const herdr = report.herdr;
  const seen = new Set<string>();
  const machines = herdr.state !== 'ready' ? [] : herdr.machines.flatMap(machine => {
    // The logical Herdr alias is sufficient for a recommendation. Never send hostnames,
    // addresses, paths, version or raw native diagnostics to the PM provider.
    if (!HC_MACHINE_NAME.test(machine.name) || containsSecret(machine.name) || seen.has(machine.name)) return [];
    seen.add(machine.name);
    return [{ name: machine.name, connection: machine.state, seats: machine.seats,
      load: machine.load === null ? null : { observed_at: machineInstant(machine.load.read_at), ...load(machine.load) } }];
  });
  return { observed_at: machineInstant(report.read_at), local: { seats: report.local.seats, ...load(report.local) },
    herdr: { state: herdr.state, machines: machines.slice(0, 32),
      partial: herdr.state === 'ready' && machines.length !== herdr.machines.length || machines.length > 32 } };
}

export type PmResources = {
  readonly scope: 'owner_local_private';
  readonly machines: ReturnType<typeof projectPmMachines> | null;
  readonly allowances: ReturnType<typeof readPmAllowances>;
  readonly dispatch: 'local_only';
};

/** On-demand projection. One request shares this existing reader; never polls
 * or probes remote machines. A connected machine without a load is unknown. */
export function createPmResourcesReader(env: NodeJS.ProcessEnv, report = createMachinesReader(env).report,
  now: () => number = Date.now): (signal: AbortSignal) => Promise<PmResources | null> {
  return async signal => {
    if (signal.aborted) return null;
    const machines = await report().then(projectPmMachines, () => null).catch(() => null);
    if (signal.aborted) return null;
    return { scope: 'owner_local_private', machines, allowances: readPmAllowances(env, now()), dispatch: 'local_only' };
  };
}
