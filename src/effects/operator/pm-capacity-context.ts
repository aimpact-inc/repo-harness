import { QUOTA_CACHE_TTL_MS, type QuotaAccountReport, type QuotaReport } from '../../core/board/seats-dispatch/quota';
import { quotaProviderKey, readQuotaCache, reusableCachedEntry } from '../board/seats-dispatch/quota-cache';

/** Cache-only view. A missing, reset, stale or mismatched provider entry does not trigger a native probe. */
export function readPmCachedQuota(env: NodeJS.ProcessEnv, nowMs: number, read: (env: NodeJS.ProcessEnv) => QuotaReport | null = readQuotaCache): readonly QuotaAccountReport[] {
  if (!Number.isFinite(nowMs)) return [];
  let cached: QuotaReport | null;
  try { cached = read(env); } catch { return []; }
  if (cached === null) return [];
  return cached.accounts.flatMap(row => {
    if (cached.accounts.filter(other => other.account === row.account).length !== 1) return [];
    try {
      const key = quotaProviderKey(row.account, env);
      const hit = reusableCachedEntry(cached, row.account, key, nowMs, QUOTA_CACHE_TTL_MS);
      return hit === null ? [] : [hit.report];
    } catch { return []; }
  });
}
