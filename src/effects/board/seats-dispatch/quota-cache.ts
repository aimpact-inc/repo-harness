import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  CLAUDE_QUOTA_CAPTURE_PATH,
  decodeQuotaDayStarts,
  decodeQuotaReport,
  QUOTA_CACHE_PATH,
  QUOTA_DAY_START_PATH,
  QUOTA_STALE_MS,
  quotaDayStarts,
  type QuotaAccount,
  type QuotaAccountReport,
  type QuotaCacheEntryMeta,
  type QuotaDayStarts,
  type QuotaReading,
  type QuotaReport,
} from '../../../core/board/seats-dispatch/quota';
import { sha256Prefixed } from '../../../core/evidence/sha256';
import { publishFileByRename, retryWindowsSharingRace } from '../../atomic-append';
import { withExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { requireHome } from '../../repo-harness-home';
import { agyProbeEnv } from '../seats-catalog';

const QUOTA_CACHE_FILE_LIMIT = 64 * 1024;

export interface CachedAccountHit {
  readonly report: QuotaAccountReport;
  readonly meta: QuotaCacheEntryMeta;
}

export function quotaCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(requireHome(env), ...QUOTA_CACHE_PATH);
}

function resolvedPath(value: string | undefined, fallback: string): string {
  return resolve(value && value.length > 0 ? value : fallback);
}

/**
 * Deterministic digest binding a cached provider entry to the active provider profile
 * (resolved `CODEX_HOME` for Codex, probe profile env for Antigravity, capture path for Claude).
 */
export function quotaProviderKey(account: QuotaAccount, env: NodeJS.ProcessEnv): string {
  const home = requireHome(env);
  switch (account) {
    case 'claude':
      return sha256Prefixed(JSON.stringify({
        account,
        capture: resolve(join(env.HOME ?? home, ...CLAUDE_QUOTA_CAPTURE_PATH)),
      }));
    case 'chatgpt':
      return sha256Prefixed(JSON.stringify({
        account,
        codex_home: resolvedPath(env.CODEX_HOME, join(home, '.codex')),
      }));
    case 'agy_gemini':
    case 'agy_other': {
      const probe = agyProbeEnv(env);
      return sha256Prefixed(JSON.stringify({
        account,
        home: resolve(probe.HOME ?? home),
        xdg_config_home: probe.XDG_CONFIG_HOME ? resolve(probe.XDG_CONFIG_HOME) : null,
        xdg_data_home: probe.XDG_DATA_HOME ? resolve(probe.XDG_DATA_HOME) : null,
        xdg_state_home: probe.XDG_STATE_HOME ? resolve(probe.XDG_STATE_HOME) : null,
        xdg_cache_home: probe.XDG_CACHE_HOME ? resolve(probe.XDG_CACHE_HOME) : null,
        agy_bin: probe.OAR_ANTIGRAVITY_BIN ? resolve(probe.OAR_ANTIGRAVITY_BIN) : null,
        gateway_url: probe.AGY_LLM_GATEWAY_URL ?? null,
      }));
    }
    case 'google_ai_ultra':
    case 'gemini_app':
      return sha256Prefixed(JSON.stringify({ account, home: resolve(home) }));
  }
}

function checkQuotaCacheDirectories(path: string, create: boolean): void {
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!lstatSync(directory).isDirectory()) throw new Error('quota_cache_invalid_path');
  }
}

function readQuotaFile<T>(path: string, decode: (value: unknown) => T): T {
  if (!lstatSync(path).isFile()) throw new Error('quota_cache_invalid_path');
  const fd = retryWindowsSharingRace(() =>
    openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > QUOTA_CACHE_FILE_LIMIT) {
      throw new Error('quota_cache_invalid_path');
    }
    return decode(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

function readQuotaCacheFile(path: string): QuotaReport {
  const report = readQuotaFile(path, decodeQuotaReport);
  if (!Number.isFinite(Date.parse(report.read_at))) throw new Error('quota_cache_invalid_timestamp');
  return report;
}

function readQuotaDayStarts(path: string): QuotaDayStarts {
  try {
    checkQuotaCacheDirectories(path, false);
    return readQuotaFile(path, decodeQuotaDayStarts);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** Keep the first reading of the present day for each account, under the cache lock so that parallel reads keep the same one. */
export function recordQuotaDayStarts(readings: readonly QuotaReading[], env: NodeJS.ProcessEnv, nowMs: number): QuotaDayStarts {
  const path = join(requireHome(env), ...QUOTA_DAY_START_PATH);
  let stored: QuotaDayStarts = {};
  try {
    stored = readQuotaDayStarts(path);
    if (quotaDayStarts(readings, stored, nowMs) === stored) return stored;
    checkQuotaCacheDirectories(path, true);
    return withExclusiveDirectoryLock(realpathSync(dirname(path)), 'report.lock', () => {
      const merged = quotaDayStarts(readings, readQuotaDayStarts(path), nowMs);
      publishFileByRename(path, Buffer.from(`${JSON.stringify(merged)}\n`), `${path}.tmp-${randomUUID()}`);
      return merged;
    }, { reclaimStaleOwner: true });
  } catch {
    // Preserve unowned files and keep quota reads available; this read then starts the day.
    return quotaDayStarts(readings, stored, nowMs);
  }
}

export function readQuotaCache(env: NodeJS.ProcessEnv = process.env): QuotaReport | null {
  try {
    const path = quotaCachePath(env);
    checkQuotaCacheDirectories(path, false);
    return readQuotaCacheFile(path);
  } catch {
    return null;
  }
}

/**
 * Returns the cached entry only when its bound provider identity matches, its own `fetched_at`
 * is within `maxAgeMs`, no active window has crossed its reset since fetch, and a fresh reading
 * has not aged past `QUOTA_STALE_MS`.
 */
export function reusableCachedEntry(
  cached: QuotaReport | null,
  account: QuotaAccount,
  expectedProviderKey: string,
  nowMs: number,
  maxAgeMs: number,
): CachedAccountHit | null {
  if (cached === null || maxAgeMs <= 0) return null;
  const entry = cached.accounts.find(item => item.account === account);
  const meta = cached.cache?.[account];
  if (entry === undefined || meta === undefined || meta.provider_key !== expectedProviderKey) return null;
  const fetchedAtMs = Date.parse(meta.fetched_at);
  if (!Number.isFinite(fetchedAtMs)) return null;
  const ageMs = nowMs - fetchedAtMs;
  if (ageMs < 0 || ageMs >= maxAgeMs) return null;
  // Re-probe if an active window reset since this provider was fetched so callers do not stall on post-reset unknown.
  if (entry.windows.some(window => {
    if (window.resets_at === null) return false;
    const resetMs = Date.parse(window.resets_at);
    return !Number.isFinite(resetMs) || (resetMs > fetchedAtMs && resetMs <= nowMs);
  })) {
    return null;
  }
  const observedMs = entry.observed_at === null ? null : Date.parse(entry.observed_at);
  if (observedMs !== null && (!Number.isFinite(observedMs)
    || (fetchedAtMs - observedMs <= QUOTA_STALE_MS && nowMs - observedMs > QUOTA_STALE_MS))) {
    return null;
  }
  return { report: entry, meta };
}

/**
 * Publishes a validated `repo-harness.quota.v1` report at `~/.repo-harness/quota/report.json` (mode 0600).
 * Refuses to overwrite a symlink or an unowned file, and keeps a strictly newer report within the clock.
 */
export function writeQuotaCache(report: QuotaReport, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): void {
  const validated = decodeQuotaReport(report);
  const reportAtMs = Date.parse(validated.read_at);
  if (!Number.isFinite(reportAtMs)) throw new Error('quota_cache_invalid_timestamp');
  const path = quotaCachePath(env);
  checkQuotaCacheDirectories(path, true);
  withExclusiveDirectoryLock(realpathSync(dirname(path)), 'report.lock', () => {
    checkQuotaCacheDirectories(path, false);
    let previous: QuotaReport | undefined;
    try { previous = readQuotaCacheFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previous !== undefined) {
      const previousAtMs = Date.parse(previous.read_at);
      if (previousAtMs > reportAtMs && previousAtMs <= nowMs) return;
    }
    publishFileByRename(path, Buffer.from(`${JSON.stringify(validated)}\n`), `${path}.tmp-${randomUUID()}`);
  }, { reclaimStaleOwner: true });
}
