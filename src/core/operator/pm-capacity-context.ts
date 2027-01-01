import { classifyCapacitySnapshot, type CapacityConfigV1, type CapacityReadResultV1 } from '../board/seats-dispatch/capacity';
import { GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES, parseCalendarInstant, QUOTA_STALE_MS, type QuotaAccount, type QuotaAccountReport, type QuotaState, type QuotaWindowState } from '../board/seats-dispatch/quota';
import type { SeatRuntime } from '../board/seats-settings';

type KnownWindow = 300 | 10_080 | typeof GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES;
const windows: readonly KnownWindow[] = [300, 10_080, GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES];
export interface PmCapacityContext {
  readonly resources: { readonly status: 'fresh' | 'unknown'; readonly observed_at: string | null; readonly machines: readonly { readonly alias: string; readonly online: boolean; readonly runtimes: readonly SeatRuntime[] | null; readonly free_slots: null }[] };
  /** Local owner declaration, kept separate from connection and measured availability. */
  readonly declared_machine_tags: readonly {readonly alias:string;readonly tags:readonly string[]}[] | null;
  readonly local_quota: readonly { readonly account: QuotaAccount; readonly source: QuotaAccountReport['source']; readonly observed_at: string | null; readonly state: QuotaState; readonly windows: readonly { readonly window_minutes: KnownWindow; readonly used_percent: number | null; readonly resets_at: string | null; readonly state: QuotaWindowState }[] }[];
}
const expectedSource: Readonly<Record<QuotaAccount, readonly QuotaAccountReport['source'][]>> = {
  claude: ['claude_capture_file'], chatgpt: ['codex_app_server', 'magpie_quota'], agy_gemini: ['agy_usage'], agy_other: ['agy_usage'], google_ai_ultra: ['operator_mark', 'unavailable'], gemini_app: ['unavailable'],
};
const unknown = (): PmCapacityContext['resources'] => ({ status: 'unknown', observed_at: null, machines: [] });
function resources(read: CapacityReadResultV1 | null, now: number): PmCapacityContext['resources'] {
  if (read === null || read.status !== 'fresh' || read.stale || read.observed_at !== read.snapshot.observed_at) return unknown();
  try {
    const current = classifyCapacitySnapshot(read.snapshot, read.repository, read.issue, now);
    if (current.status !== 'fresh') return unknown();
    // v1 cannot prove whether a numeric slot estimate used a real managed-machine cap or the former per-parent default.
    return { status: 'fresh', observed_at: current.observed_at, machines: current.snapshot.machines.map(m => ({ alias: m.alias, online: m.online, runtimes: m.runtimes.length === 0 ? null : [...m.runtimes], free_slots: null })) };
  } catch { return unknown(); }
}
const isPercent = (v: number | null): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
function quota(account: QuotaAccountReport, now: number): PmCapacityContext['local_quota'][number] {
  const observed = account.observed_at === null ? null : parseCalendarInstant(account.observed_at);
  const verifiedObserved = observed !== null && observed <= now ? account.observed_at : null;
  const ownerMark = account.account === 'google_ai_ultra' && account.source === 'operator_mark';
  const fresh = observed !== null && observed <= now && now - observed <= QUOTA_STALE_MS;
  const projected = windows.map(minutes => {
    const matches = account.windows.filter(window => window.window_minutes === minutes);
    if (matches.length === 0) return null;
    const w = matches[0]!;
    const reset = w.resets_at === null ? null : parseCalendarInstant(w.resets_at);
    const resetValid = w.resets_at === null || (reset !== null && reset > now);
    const marked = ownerMark && minutes === GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES && observed !== null && observed <= now && reset !== null && reset > now && reset > observed && reset - observed <= minutes * 60_000 && w.used_percent === 100 && w.state === 'exhausted';
    const absent = matches.length === 1 && fresh && !ownerMark && account.source !== 'unavailable' && w.state === 'absent';
    const known = matches.length === 1 && account.source !== 'unavailable' && (ownerMark ? marked : fresh) && resetValid && w.state !== 'unknown' && w.state !== 'absent' && isPercent(w.used_percent);
    return { window_minutes: minutes, used_percent: known ? w.used_percent : null, resets_at: known && reset !== null ? new Date(reset).toISOString() : null, state: known ? w.state : absent ? 'absent' as const : 'unknown' as const };
  }).filter((w): w is NonNullable<typeof w> => w !== null);
  const allKnown = projected.some(w => w.state !== 'unknown' && w.state !== 'absent') && projected.every(w => w.state !== 'unknown');
  const state = projected.some(w => w.state === 'exhausted') ? 'exhausted' : allKnown ? account.state : 'unknown';
  return { account: account.account, source: account.source, observed_at: verifiedObserved, state, windows: projected };
}
/** Owner-global aggregate resources only; no shared worker rows, raw reasons, account credentials or launch authority. */
export function projectPmCapacityContext(capacity: CapacityReadResultV1 | null, cachedAccounts: readonly QuotaAccountReport[], nowMs: number, config:CapacityConfigV1|null=null): PmCapacityContext {
  if (!Number.isFinite(nowMs)) return { resources: unknown(), declared_machine_tags:null, local_quota: [] };
  const localQuota = (Object.keys(expectedSource) as QuotaAccount[]).flatMap(id => {
    const entries = cachedAccounts.filter(row => row.account === id);
    return entries.length === 1 && expectedSource[id].includes(entries[0]!.source) ? [quota(entries[0]!, nowMs)] : [];
  });
  return { resources: resources(capacity, nowMs), declared_machine_tags:config===null?null:Object.entries(config.machine_tags).map(([alias,tags])=>({alias,tags:[...tags]})), local_quota: localQuota };
}
export function formatPmCapacityContext(context: PmCapacityContext): string {
  return 'Owner-global read-only resource observations (not execution authority). Null or omitted means unmeasured/unavailable, not free or absent. Local cached quota is distinct from the shared capacity publisher; do not assume the same account. A physical machine being online does not establish a runtime, slot or permission. The shared v1 slot estimate has no managed-cap provenance; it is unknown to the PM. Owner-declared machine tags are purpose labels, not permissions, verified capabilities or connectivity; an unobserved alias has unknown availability.\n' + JSON.stringify(context);
}
