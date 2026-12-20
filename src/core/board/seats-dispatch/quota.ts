/**
 * Quota read model (#1716 Q1). Quota belongs to the provider account, not to
 * the host. One strict decoder per source: a missing or malformed field makes
 * its window `unknown` with a named reason. No decoder fills a default or reads
 * a second source for the same field.
 */
import { isRecord } from '../../evidence/is-record';
import type { SeatRoutingV1 } from '../seats-settings';

/**
 * The line at or above which a window is `exhausted` (#2909). The owner sets it as
 * `seats.routing.exhausted_at_or_above_used`; the seats default and its range import these values,
 * so the reading and the config keep one authority.
 */
export const DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED = 95;
/**
 * The range that a seats save accepts (#2909). The line decides only the `exhausted` state, so it stays inside the
 * percent scale, and a lower bound of 50 keeps the `tight` and `surplus` rules readable as the states below it.
 */
export const EXHAUSTED_AT_OR_ABOVE_USED_RANGE = Object.freeze({ min: 50, max: 100 });

export const QUOTA_PROTOCOL = 'repo-harness.quota.v1' as const;
export const OPERATOR_QUOTA_PATH = '/api/v1/quota' as const;
/** The Claude capture file, relative to HOME. Q1 reads it; the Q2 status line route writes it with mode 0600. */
export const CLAUDE_QUOTA_CAPTURE_PATH = ['.repo-harness', 'quota', 'claude.json'] as const;
/** The shared TTL cache file, relative to HOME. Uses `repo-harness.quota.v1` with mode 0600. */
export const QUOTA_CACHE_PATH = ['.repo-harness', 'quota', 'report.json'] as const;
/** The operator's Google AI Ultra exhaustion mark, under `$HOME` (#4264). */
export const GOOGLE_AI_ULTRA_EXHAUSTION_PATH = ['.repo-harness', 'quota', 'google-ai-ultra.json'] as const;
/** The plan's allowance is monthly. A mark resets at most one longest month after it was set. */
export const GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES = 31 * 24 * 60;
export const GOOGLE_AI_ULTRA_NO_READER_REASON = 'no Google AI Ultra quota reader';
/** Default provider probe interval; strictly shorter than `QUOTA_STALE_MS` so fresh cache hits stay valid. */
export const QUOTA_CACHE_TTL_MS = 15 * 60_000;
export const QUOTA_STALE_MS = 30 * 60_000;
const STALE_REASON = 'reading older than 30 min';
const SURPLUS_RESET_MS = 24 * 3_600_000;
/** The weekly window decides the account. Codex marks it only by this duration. */
const WEEKLY_WINDOW_MINUTES = 10_080;
const FIVE_HOUR_WINDOW_MINUTES = 300;
const NO_WEEKLY_REASON = `no window of ${WEEKLY_WINDOW_MINUTES} min`;
const RESET_AFTER_READING_REASON = 'window reset after the reading';
const RESET_BEYOND_WINDOW_REASON = 'resets_at is beyond the window length';
const UNLIMITED_CREDITS_REASON = 'unlimited credits cover usage';
const AVAILABLE_CREDITS_REASON = 'available credits cover usage';

const QUOTA_ACCOUNT_SOURCES = {
  claude: 'claude_capture_file',
  chatgpt: 'codex_app_server',
  agy_gemini: 'agy_usage',
  agy_other: 'agy_usage',
  google_ai_ultra: 'unavailable',
  gemini_app: 'unavailable',
} as const;
const MAGPIE_QUOTA_SOURCE = 'magpie_quota' as const;
/**
 * Neither Google, Pi nor OAR gives a typed allowance reading or a typed exhaustion signal for the Google AI Ultra plan,
 * so the operator marks exhaustion with its reset time (#4264). Only `google_ai_ultra` takes this source.
 */
const OPERATOR_MARK_SOURCE = 'operator_mark' as const;

export const AGY_QUOTA_DISABLED_REASON = 'Antigravity is disabled in Hosts' as const;
export type QuotaAccount = keyof typeof QUOTA_ACCOUNT_SOURCES;
export type QuotaState = 'exhausted' | 'tight' | 'normal' | 'surplus' | 'unknown';
/** An absent non-weekly window is `absent`; it does not change the account state (#1741). */
export type QuotaWindowState = QuotaState | 'absent';
/**
 * Worst first: the account takes the first state in this order that one of
 * its windows has. A window without a reading cannot prove headroom, so it
 * outranks normal and surplus (decision 6625256198). The weekly window is
 * required: a missing one counts as `unknown` in this order.
 */
export const QUOTA_STATE_ORDER: readonly QuotaState[] = ['exhausted', 'tight', 'unknown', 'normal', 'surplus'];

/** One present window of the Claude status line stdin `rate_limits` object. */
export interface ClaudeRateLimitWindow { used_percentage: number; resets_at: number }
/**
 * The Claude capture file. `rate_limits` is the status line stdin object,
 * unchanged. A window can be absent: an absent `seven_day` is `unknown`, an
 * absent `five_hour` is `absent`.
 */
export interface ClaudeQuotaCapture {
  observed_at: string;
  rate_limits: { five_hour?: ClaudeRateLimitWindow; seven_day?: ClaudeRateLimitWindow; [window: string]: unknown };
}

export interface CodexCredits { has_credits: boolean; unlimited: boolean; balance: string | null }
export type CodexCreditRouting = Pick<SeatRoutingV1, 'codex_credit_mode' | 'codex_credit_floor'>;

interface WindowSample {
  window: string;
  window_minutes: number | null;
  used_percent: number | null;
  /** Unix seconds. */
  resets_at: number | null;
  /** The source has no value (`undefined` or `null`) for this window. */
  absent: boolean;
  reason: string | null;
}

/** A decoded source reading. `reason` set means the whole reading is unknown. */
export interface QuotaReading {
  account: QuotaAccount;
  source: typeof QUOTA_ACCOUNT_SOURCES[QuotaAccount] | typeof MAGPIE_QUOTA_SOURCE | typeof OPERATOR_MARK_SOURCE;
  observed_at: string | null;
  reason: string | null;
  windows: WindowSample[];
  /** The host's existing credit policy, bound by the ChatGPT quota reader. */
  credit_routing?: CodexCreditRouting;
  codex?: { plan_type: string | null; credits: CodexCredits | null; rate_limit_reached_type: string | null; field_errors: string[] };
}

export interface QuotaWindowReport {
  window: string;
  window_minutes: number | null;
  used_percent: number | null;
  resets_at: string | null;
  elapsed_percent: number | null;
  pace: number | null;
  state: QuotaWindowState;
  reason: string | null;
}

export interface QuotaAccountReport {
  account: QuotaAccount;
  source: QuotaReading['source'];
  observed_at: string | null;
  state: QuotaState;
  reason: string | null;
  windows: QuotaWindowReport[];
  codex?: QuotaReading['codex'];
}

export interface QuotaCacheEntryMeta {
  readonly fetched_at: string;
  readonly provider_key: string;
}

export interface QuotaReport {
  protocol: typeof QUOTA_PROTOCOL;
  read_at: string;
  accounts: QuotaAccountReport[];
  /** Per-account cache metadata stored on disk in `report.json`; omitted on live wire responses. */
  cache?: Partial<Record<QuotaAccount, QuotaCacheEntryMeta>>;
}

/** Only a valid weekly window can decide a seat mode. Other windows still set the hard stop. */
export function weeklyRemainingPercent(account: QuotaAccountReport | undefined): number | null {
  const weekly = account?.windows.find(window => window.window_minutes === WEEKLY_WINDOW_MINUTES);
  return weekly === undefined || weekly.state === 'unknown' || weekly.used_percent === null ? null : 100 - weekly.used_percent;
}

/** Weekly pace (`used - elapsed`) from a valid weekly window, or null when unmeasured or unknown. */
export function weeklyQuotaPace(account: QuotaAccountReport | undefined): number | null {
  const weekly = account?.windows.find(window => window.window_minutes === WEEKLY_WINDOW_MINUTES);
  return weekly === undefined || weekly.state === 'unknown' || weekly.state === 'absent' ? null : weekly.pace;
}

/** State of the weekly window, or `'unknown'` when absent or unmeasured. */
export function weeklyQuotaState(account: QuotaAccountReport | undefined): QuotaState {
  const weekly = account?.windows.find(window => window.window_minutes === WEEKLY_WINDOW_MINUTES);
  return weekly === undefined || weekly.state === 'absent' ? 'unknown' : weekly.state;
}

/** State of the 5-hour window, or `'absent'` when the reading has no 5-hour window. */
export function fiveHourQuotaState(account: QuotaAccountReport | undefined): QuotaWindowState {
  const fiveHour = account?.windows.find(window => window.window_minutes === FIVE_HOUR_WINDOW_MINUTES);
  return fiveHour === undefined ? 'absent' : fiveHour.state;
}

/** True when `classifyQuotaReading` cleared a tight or exhausted ChatGPT account via configured credits. */
export function accountCoveredByCredits(account: QuotaAccountReport | undefined): boolean {
  return account?.account === 'chatgpt'
    && (account.reason === UNLIMITED_CREDITS_REASON || account.reason === AVAILABLE_CREDITS_REASON);
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** Validates the wire report without changing the provider read model. */
export function decodeQuotaReport(value: unknown): QuotaReport {
  const object = (value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> => {
    const row = record(value);
    if (!row || keys.some(key => !Object.hasOwn(row, key)) || Object.keys(row).some(key => !keys.includes(key) && !optional.includes(key))) {
      throw new Error('Invalid quota report fields');
    }
    return row;
  };
  const string = (value: unknown) => typeof value === 'string';
  const nullableString = (value: unknown) => value === null || string(value);
  const nullableNumber = (value: unknown) => value === null || (typeof value === 'number' && Number.isFinite(value));
  const state = (value: unknown) => QUOTA_STATE_ORDER.includes(value as QuotaState);
  const expectValid = (valid: boolean): void => { if (!valid) throw new Error('Invalid quota report value'); };
  const report = object(value, ['protocol', 'read_at', 'accounts'], ['cache']);
  expectValid(report.protocol === QUOTA_PROTOCOL && string(report.read_at) && Array.isArray(report.accounts));
  for (const value of report.accounts as unknown[]) {
    const account = object(value, ['account', 'source', 'observed_at', 'state', 'reason', 'windows'], ['codex']);
    expectValid(typeof account.account === 'string' && Object.hasOwn(QUOTA_ACCOUNT_SOURCES, account.account)
      && (account.source === MAGPIE_QUOTA_SOURCE ? account.account === 'chatgpt'
        : account.source === OPERATOR_MARK_SOURCE ? account.account === 'google_ai_ultra'
        : Object.values(QUOTA_ACCOUNT_SOURCES).includes(account.source as typeof QUOTA_ACCOUNT_SOURCES[QuotaAccount]))
      && nullableString(account.observed_at) && state(account.state) && nullableString(account.reason) && Array.isArray(account.windows));
    for (const value of account.windows as unknown[]) {
      const window = object(value, ['window', 'window_minutes', 'used_percent', 'resets_at', 'elapsed_percent', 'pace', 'state', 'reason']);
      expectValid(string(window.window) && nullableNumber(window.window_minutes) && nullableNumber(window.used_percent)
        && nullableString(window.resets_at) && nullableNumber(window.elapsed_percent) && nullableNumber(window.pace)
        && (state(window.state) || window.state === 'absent') && nullableString(window.reason));
    }
    if (Object.hasOwn(account, 'codex')) {
      const codex = object(account.codex, ['plan_type', 'credits', 'rate_limit_reached_type', 'field_errors']);
      expectValid(nullableString(codex.plan_type) && nullableString(codex.rate_limit_reached_type)
        && Array.isArray(codex.field_errors) && codex.field_errors.every(string));
      if (codex.credits !== null) {
        const credits = object(codex.credits, ['has_credits', 'unlimited', 'balance']);
        expectValid(typeof credits.has_credits === 'boolean' && typeof credits.unlimited === 'boolean' && nullableString(credits.balance));
      }
    }
  }
  if (Object.hasOwn(report, 'cache')) {
    const cache = record(report.cache);
    expectValid(cache !== null);
    for (const [key, entryValue] of Object.entries(cache!)) {
      expectValid(Object.hasOwn(QUOTA_ACCOUNT_SOURCES, key));
      const entry = object(entryValue, ['fetched_at', 'provider_key']);
      expectValid(string(entry.fetched_at) && ISO_UTC.test(entry.fetched_at) && Number.isFinite(Date.parse(entry.fetched_at))
        && string(entry.provider_key) && /^sha256:[0-9a-f]{64}$/u.test(entry.provider_key));
    }
  }
  return value as QuotaReport;
}

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

export function unknownQuotaReading(account: QuotaAccount, reason: string): QuotaReading {
  return { account, source: QUOTA_ACCOUNT_SOURCES[account], observed_at: null, reason, windows: [] };
}

const CALENDAR_INSTANT = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d\d):(\d\d))$/;

/**
 * Epoch ms of an ISO 8601 instant with `Z` or an offset, or null. `Date.parse` rolls a day that does not exist
 * (`2027-02-29`) into the next month, so every field must name a real calendar date and clock time.
 */
export function parseCalendarInstant(text: string): number | null {
  const match = CALENDAR_INSTANT.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second = 0, offsetHour = 0, offsetMinute = 0] =
    [match[1], match[2], match[3], match[4], match[5], match[6], match[9], match[10]].map(field => field === undefined ? undefined : Number(field));
  const fraction = match[7] === undefined ? 0 : Number(match[7].padEnd(3, '0'));
  if (hour! > 23 || minute! > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const wall = Date.UTC(year!, month! - 1, day!, hour!, minute!, second, fraction);
  const date = new Date(wall);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month! - 1 || date.getUTCDate() !== day) return null;
  return wall - (match[8] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute) * 60_000;
}

/** The operator's Google AI Ultra exhaustion mark (#4264): the allowance is used up until `resets_at`. */
export interface GoogleAiUltraExhaustionMark {
  readonly marked_at: string;
  readonly resets_at: string;
}

/** Strict decoder for the mark file. A reset at or before the mark, or beyond one allowance window after it, is invalid. */
export function decodeGoogleAiUltraExhaustionMark(value: unknown): GoogleAiUltraExhaustionMark {
  const row = record(value);
  if (!row || Object.keys(row).length !== 2 || !Object.hasOwn(row, 'marked_at') || !Object.hasOwn(row, 'resets_at')) {
    throw new Error('google_ai_ultra_mark_invalid: expected exactly marked_at and resets_at');
  }
  const { marked_at: markedAt, resets_at: resetsAt } = row;
  const markedMs = typeof markedAt === 'string' && ISO_UTC.test(markedAt) ? parseCalendarInstant(markedAt) : null;
  const resetsMs = typeof resetsAt === 'string' && ISO_UTC.test(resetsAt) ? parseCalendarInstant(resetsAt) : null;
  if (markedMs === null || resetsMs === null) {
    throw new Error('google_ai_ultra_mark_invalid: marked_at and resets_at must be ISO UTC instants');
  }
  if (resetsMs <= markedMs
    || resetsMs - markedMs > GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES * 60_000) {
    throw new Error('google_ai_ultra_mark_invalid: resets_at must be after marked_at and within 31 days of it');
  }
  return { marked_at: markedAt as string, resets_at: resetsAt as string };
}

/**
 * The `google_ai_ultra` reading. Without a mark, or after its reset, the account has no reader. A live mark is one
 * monthly window at 100 % used that resets at the operator's time, so routing skips the account until then.
 */
export function googleAiUltraQuotaReading(mark: GoogleAiUltraExhaustionMark | null, nowMs: number): QuotaReading {
  if (mark === null || Date.parse(mark.resets_at) <= nowMs) return unknownQuotaReading('google_ai_ultra', GOOGLE_AI_ULTRA_NO_READER_REASON);
  return {
    account: 'google_ai_ultra', source: OPERATOR_MARK_SOURCE, observed_at: mark.marked_at, reason: null,
    windows: [{ window: 'monthly', window_minutes: GOOGLE_AI_ULTRA_ALLOWANCE_WINDOW_MINUTES, used_percent: 100,
      resets_at: Date.parse(mark.resets_at) / 1000, absent: false, reason: null }],
  };
}

function claudeWindow(rateLimits: Record<string, unknown>, window: 'five_hour' | 'seven_day', minutes: number): WindowSample {
  const sample: WindowSample = { window, window_minutes: minutes, used_percent: null, resets_at: null, absent: false, reason: null };
  if (rateLimits[window] === undefined || rateLimits[window] === null) return { ...sample, absent: true, reason: `${window} absent` };
  const value = record(rateLimits[window]);
  if (!value) return { ...sample, reason: `${window} is not an object` };
  const used = value.used_percentage, resets = value.resets_at;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return { ...sample, reason: `${window}.used_percentage missing or not 0-100` };
  if (typeof resets !== 'number' || !Number.isFinite(resets) || resets <= 0) return { ...sample, reason: `${window}.resets_at missing or not Unix seconds` };
  return { ...sample, used_percent: used, resets_at: resets };
}

/** Decodes the Claude capture file. Q2 decodes its own output with this function before it writes the file. */
export function decodeClaudeQuotaCapture(value: unknown): QuotaReading {
  const capture = record(value);
  if (!capture || Object.keys(capture).sort().join(',') !== 'observed_at,rate_limits') return unknownQuotaReading('claude', 'capture is not { observed_at, rate_limits }');
  const observed = capture.observed_at;
  if (typeof observed !== 'string' || !ISO_UTC.test(observed) || !Number.isFinite(Date.parse(observed))) return unknownQuotaReading('claude', 'observed_at is not ISO-8601 UTC');
  const rateLimits = record(capture.rate_limits);
  if (!rateLimits) return { ...unknownQuotaReading('claude', 'rate_limits is not an object'), observed_at: observed };
  return {
    account: 'claude', source: 'claude_capture_file', observed_at: observed, reason: null,
    windows: [claudeWindow(rateLimits, 'five_hour', FIVE_HOUR_WINDOW_MINUTES), claudeWindow(rateLimits, 'seven_day', WEEKLY_WINDOW_MINUTES)],
  };
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function codexWindow(snapshot: Record<string, unknown>, window: 'primary' | 'secondary'): WindowSample {
  const sample: WindowSample = { window, window_minutes: null, used_percent: null, resets_at: null, absent: false, reason: null };
  if (snapshot[window] === undefined || snapshot[window] === null) return { ...sample, absent: true, reason: `${window} absent` };
  const value = record(snapshot[window]);
  if (!value) return { ...sample, reason: `${window} is not an object` };
  const minutes = value.windowDurationMins, used = value.usedPercent, resets = value.resetsAt;
  if (!positiveInteger(minutes)) return { ...sample, reason: `${window}.windowDurationMins missing or not a positive integer` };
  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return { ...sample, window_minutes: minutes, reason: `${window}.usedPercent missing or not a non-negative integer` };
  if (!positiveInteger(resets)) return { ...sample, window_minutes: minutes, used_percent: used, reason: `${window}.resetsAt missing or not Unix seconds` };
  return { ...sample, window_minutes: minutes, used_percent: used, resets_at: resets };
}

/** Decodes the `account/rateLimits/read` result (codex app-server v2). It reads only `rateLimits`, never `rateLimitsByLimitId`. */
export function decodeCodexRateLimitsResult(value: unknown, observedAt: string): QuotaReading {
  const snapshot = record(record(value)?.rateLimits);
  if (!snapshot) return { ...unknownQuotaReading('chatgpt', 'result.rateLimits is not an object'), observed_at: observedAt };
  const reading: QuotaReading = {
    account: 'chatgpt', source: 'codex_app_server', observed_at: observedAt, reason: null,
    windows: [codexWindow(snapshot, 'primary'), codexWindow(snapshot, 'secondary')],
  };
  const reached = snapshot.rateLimitReachedType;
  if (reached !== null && reached !== undefined && typeof reached !== 'string') return { ...reading, reason: 'rateLimitReachedType is not a string or null' };
  const fieldErrors: string[] = [];
  const plan = snapshot.planType;
  if (plan !== null && plan !== undefined && typeof plan !== 'string') fieldErrors.push('planType is not a string or null');
  let credits: CodexCredits | null = null;
  if (snapshot.credits !== null && snapshot.credits !== undefined) {
    const value = record(snapshot.credits);
    if (value && typeof value.hasCredits === 'boolean' && typeof value.unlimited === 'boolean' && (value.balance === null || value.balance === undefined || typeof value.balance === 'string')) {
      credits = { has_credits: value.hasCredits, unlimited: value.unlimited, balance: typeof value.balance === 'string' ? value.balance : null };
    } else fieldErrors.push('credits is not { hasCredits, unlimited, balance }');
  }
  return {
    ...reading,
    codex: { plan_type: typeof plan === 'string' ? plan : null, credits, rate_limit_reached_type: typeof reached === 'string' ? reached : null, field_errors: fieldErrors },
  };
}

const MAGPIE_CODEX_WINDOWS = [
  { name: '5 hours', window: '5h', minutes: FIVE_HOUR_WINDOW_MINUTES },
  { name: '7 days', window: 'weekly', minutes: WEEKLY_WINDOW_MINUTES },
] as const;

function decodeMagpieWindow(rows: readonly (Record<string, unknown> | null)[], { name, window, minutes }: typeof MAGPIE_CODEX_WINDOWS[number]): WindowSample | null {
  const matches = rows.filter(row => row?.name === name);
  const row = matches.length === 1 ? matches[0] : null;
  if (!row) return null;
  const used = row.used;
  const resetsMs = typeof row.resetsAt === 'string' ? Date.parse(row.resetsAt) : NaN;
  const usedPercent = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? used : null;
  const resetsAt = Number.isFinite(resetsMs) ? resetsMs / 1000 : null;
  const reason = usedPercent === null || resetsAt === null ? `${name} usage or reset time unavailable` : null;
  return { window, window_minutes: minutes, used_percent: usedPercent, resets_at: resetsAt, absent: false, reason };
}

/** Projects the subscription card from `magpie quota codex --json` without account identity. */
export function decodeMagpieCodexQuota(value: unknown): QuotaReading | null {
  if (!Array.isArray(value)) return null;
  const cards = value.map(record).filter(card => card?.provider === 'codex' && card.kind === 'subscription');
  const card = cards.length === 1 ? cards[0] : null;
  if (!card || card.error || typeof card.readAt !== 'string') return null;
  const observedMs = Date.parse(card.readAt);
  if (!Number.isFinite(observedMs)) return null;

  const balance = typeof card.balance === 'string' ? /^(\d+(?:\.\d+)?) credits$/.exec(card.balance)?.[1] : undefined;
  const credits = balance !== undefined && Number.isFinite(Number(balance))
    ? { has_credits: Number(balance) > 0, unlimited: false, balance } : null;
  const rows = Array.isArray(card.windows) ? card.windows.map(record) : [];
  const windows = MAGPIE_CODEX_WINDOWS.map(window => decodeMagpieWindow(rows, window)).filter(window => window !== null);
  if (credits === null && !windows.some(window => window.reason === null)) return null;
  return {
    account: 'chatgpt', source: MAGPIE_QUOTA_SOURCE, observed_at: new Date(observedMs).toISOString(),
    reason: null, windows, codex: { plan_type: null, credits, rate_limit_reached_type: null, field_errors: [] },
  };
}

export type AgyQuotaAccount = 'agy_gemini' | 'agy_other';

const AGY_USAGE_POOLS = new Map<string, AgyQuotaAccount>([
  ['Gemini Models', 'agy_gemini'],
  ['Claude and GPT models', 'agy_other'],
]);
const AGY_WEEKLY_WINDOW = { window: 'weekly', window_minutes: WEEKLY_WINDOW_MINUTES };
const AGY_USAGE_WINDOWS = new Map([
  ['Weekly Limit Remaining', AGY_WEEKLY_WINDOW],
  ['Five Hour Limit Remaining', { window: '5h', window_minutes: FIVE_HOUR_WINDOW_MINUTES }],
]);

/** Decodes the tab-separated output of one `agy -p /usage` call. */
export function decodeAgyUsage(stdout: string, observedAt: string): Record<AgyQuotaAccount, QuotaReading> | null {
  const samples: Record<AgyQuotaAccount, WindowSample[]> = { agy_gemini: [], agy_other: [] };
  for (const line of stdout.replace(/\r?\n$/u, '').split(/\r?\n/u)) {
    const columns = line.split('\t');
    if (columns.length !== 4) return null;
    const [pool, label, remaining, reset] = columns;
    const account = AGY_USAGE_POOLS.get(pool), window = AGY_USAGE_WINDOWS.get(label);
    if (account === undefined || window === undefined || !/^\d+(?:\.\d+)?%$/u.test(remaining)) return null;
    const percent = Number(remaining.slice(0, -1));
    if (percent > 100 || samples[account].some(sample => sample.window === window.window)) return null;
    // agy can leave the reset field empty for a full five-hour window or report the Unix epoch for an unscheduled reset.
    let resetsAt: number | null = null;
    if (reset === '') {
      if (window.window_minutes !== FIVE_HOUR_WINDOW_MINUTES || remaining !== '100%') return null;
    } else {
      if (!ISO_UTC.test(reset)) return null;
      const resetMs = Date.parse(reset);
      if (!Number.isFinite(resetMs) || resetMs < 0 || new Date(resetMs).toISOString().slice(0, 19) !== reset.slice(0, 19)) return null;
      if (resetMs !== 0) resetsAt = resetMs / 1000;
    }
    samples[account].push({ ...window, used_percent: 100 - percent, resets_at: resetsAt, absent: false, reason: null });
  }
  const reading = (account: AgyQuotaAccount): QuotaReading => {
    const windows = samples[account];
    if (!windows.some(window => window.window_minutes === WEEKLY_WINDOW_MINUTES)) {
      windows.push({ ...AGY_WEEKLY_WINDOW, used_percent: null, resets_at: null, absent: true, reason: 'agy /usage did not report a weekly limit' });
    }
    return { account, source: QUOTA_ACCOUNT_SOURCES[account], observed_at: observedAt, reason: null, windows };
  };
  return { agy_gemini: reading('agy_gemini'), agy_other: reading('agy_other') };
}

const round = (value: number) => Math.round(value * 10) / 10;

function classifyWindow(sample: WindowSample, nowMs: number, readingReason: string | null, exhaustedAtOrAboveUsed: number): QuotaWindowReport {
  const report: QuotaWindowReport = {
    window: sample.window, window_minutes: sample.window_minutes, used_percent: sample.used_percent,
    resets_at: sample.resets_at === null ? null : new Date(sample.resets_at * 1000).toISOString(),
    elapsed_percent: null, pace: null, state: 'unknown', reason: readingReason ?? sample.reason,
  };
  // An absent Codex window has no duration, so it is never the weekly window.
  if (readingReason === null && sample.absent && sample.window_minutes !== WEEKLY_WINDOW_MINUTES) return { ...report, state: 'absent' };
  if (report.reason !== null || sample.used_percent === null || sample.window_minutes === null) return report;
  const used = sample.used_percent;
  const usageState = used >= exhaustedAtOrAboveUsed ? 'exhausted' : 100 - used < 15 ? 'tight' : 'normal';
  if (sample.resets_at === null) return { ...report, state: usageState };
  const remainingMs = sample.resets_at * 1000 - nowMs, windowMs = sample.window_minutes * 60_000;
  if (remainingMs <= 0) return { ...report, reason: RESET_AFTER_READING_REASON };
  if (remainingMs > windowMs) return { ...report, reason: RESET_BEYOND_WINDOW_REASON };
  const elapsed = 100 * (1 - remainingMs / windowMs), pace = used - elapsed;
  const state = usageState !== 'normal' ? usageState
    : pace > 15 ? 'tight' : pace < -25 && remainingMs < SURPLUS_RESET_MS ? 'surplus' : 'normal';
  return { ...report, elapsed_percent: round(elapsed), pace: round(pace), state };
}

function codexCreditReason(reading: QuotaReading, reached: string | null): string | null {
  const routing = reading.credit_routing, credits = reading.codex?.credits;
  if (reading.account !== 'chatgpt' || routing?.codex_credit_mode !== 'all' || !credits) return null;
  if (credits.unlimited) return UNLIMITED_CREDITS_REASON;
  const balance = Number(credits.balance);
  return reached === null && Number.isFinite(balance) && balance > 0 && balance >= routing.codex_credit_floor
    ? AVAILABLE_CREDITS_REASON : null;
}

/** The worst window state wins unless all seats can use credits. A missing weekly window counts as unknown. */
export function classifyQuotaReading(reading: QuotaReading, nowMs: number, exhaustedAtOrAboveUsed: number = DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED): QuotaAccountReport {
  const stale = reading.reason === null && reading.observed_at !== null && nowMs - Date.parse(reading.observed_at) > QUOTA_STALE_MS;
  const windows = reading.windows.map<QuotaWindowReport>(sample => {
    const window = classifyWindow(sample, nowMs, reading.reason, exhaustedAtOrAboveUsed);
    return stale && window.state !== 'exhausted'
      ? { ...window, state: 'unknown', reason: STALE_REASON, elapsed_percent: null, pace: null }
      : window;
  });
  const reason = stale && !windows.some(window => window.state === 'exhausted') ? STALE_REASON : reading.reason;
  const reached = reason === null ? reading.codex?.rate_limit_reached_type ?? null : null;
  const weekly = reading.windows.some(sample => sample.window_minutes === WEEKLY_WINDOW_MINUTES);
  // A missing weekly reading is one more `unknown` candidate: exhausted or tight on another window still wins.
  const state: QuotaState = reason !== null ? 'unknown'
    : reached !== null ? 'exhausted'
      : QUOTA_STATE_ORDER.find(candidate => (candidate === 'unknown' && !weekly) || windows.some(window => window.state === candidate)) ?? 'unknown';
  const creditReason = state === 'tight' || state === 'exhausted' ? codexCreditReason(reading, reached) : null;
  const accountReason = reason ?? creditReason ?? (reached !== null ? `rate_limit_reached_type ${reached}` : !weekly ? NO_WEEKLY_REASON : null);
  return {
    account: reading.account, source: reading.source, observed_at: reading.observed_at, state: creditReason === null ? state : 'normal',
    reason: accountReason, windows,
    ...(reading.codex ? { codex: reading.codex } : {}),
  };
}

/**
 * Projects a classified `QuotaAccountReport` back into a `QuotaReading` so a cached
 * `repo-harness.quota.v1` report can be re-classified at a new clock, exhaustion line,
 * or Codex credit routing policy without re-running provider probes.
 */
export function quotaReadingFromReport(account: QuotaAccountReport, creditRouting?: CodexCreditRouting): QuotaReading {
  const readingReason = account.state === 'unknown'
    && account.reason !== null
    && account.reason !== NO_WEEKLY_REASON
    && (account.reason !== STALE_REASON || account.observed_at === null)
    ? account.reason
    : null;
  const windows: WindowSample[] = account.windows.map(window => {
    const absent = window.state === 'absent'
      || (window.used_percent === null && window.resets_at === null && window.reason === `${window.window} absent`);
    const resetsMs = window.resets_at === null ? null : Date.parse(window.resets_at);
    const invalidReset = resetsMs !== null && !Number.isFinite(resetsMs);
    const reason = invalidReset
      ? (window.reason ?? 'invalid resets_at')
      : window.reason === STALE_REASON
        || window.reason === RESET_AFTER_READING_REASON
        || window.reason === RESET_BEYOND_WINDOW_REASON
        ? null
        : window.reason;
    return {
      window: window.window,
      window_minutes: window.window_minutes,
      used_percent: window.used_percent,
      resets_at: resetsMs !== null && Number.isFinite(resetsMs) ? resetsMs / 1000 : null,
      absent,
      reason,
    };
  });
  return {
    account: account.account,
    source: account.source,
    observed_at: account.observed_at,
    reason: readingReason,
    windows,
    ...(account.account === 'chatgpt' && account.codex?.credits && creditRouting !== undefined
      ? { credit_routing: { codex_credit_mode: creditRouting.codex_credit_mode, codex_credit_floor: creditRouting.codex_credit_floor } }
      : {}),
    ...(account.codex ? { codex: account.codex } : {}),
  };
}

/** The first scheduled reset of an exhausted window, or of a provider-reported Codex limit. */
export function accountExhaustedResetAt(account: QuotaAccountReport | undefined, nowMs: number): string | null {
  let resetAt: string | null = null;
  let earliestMs = Infinity;
  const reached = account?.codex?.rate_limit_reached_type != null;
  for (const window of account?.windows ?? []) {
    if (window.resets_at === null || (!reached && window.state !== 'exhausted') || !ISO_UTC.test(window.resets_at)) continue;
    const resetMs = Date.parse(window.resets_at);
    if (resetMs > nowMs && resetMs < earliestMs) {
      resetAt = window.resets_at;
      earliestMs = resetMs;
    }
  }
  return resetAt;
}

export function buildQuotaReport(readings: readonly QuotaReading[], nowMs: number,
  exhaustedAtOrAboveUsed: number = DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED): QuotaReport {
  return { protocol: QUOTA_PROTOCOL, read_at: new Date(nowMs).toISOString(),
    accounts: readings.map(reading => classifyQuotaReading(reading, nowMs, exhaustedAtOrAboveUsed)) };
}

function formatWindow(window: QuotaWindowReport, nowMs: number): string {
  if (window.state === 'absent') return `${window.window} absent`;
  if (window.state === 'unknown') return `${window.window} unknown (${window.reason})`;
  const usage = `${window.window} ${window.state} ${window.used_percent}% used`;
  if (window.resets_at === null) return usage;
  const hours = round((Date.parse(window.resets_at) - nowMs) / 3_600_000);
  return `${usage}, pace ${window.pace! > 0 ? '+' : ''}${window.pace}, resets ${window.resets_at} (${hours} h)`;
}

function formatAge(ageMs: number): string {
  const seconds = Math.floor(Math.abs(ageMs) / 1000);
  let duration: string;
  if (seconds < 60) {
    duration = `${seconds}s`;
  } else {
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
      duration = `${minutes}m`;
    } else {
      const hours = Math.floor(minutes / 60);
      const remMinutes = minutes % 60;
      duration = remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
    }
  }
  return ageMs < 0 ? `${duration} ahead` : `${duration} ago`;
}

function formatObservedFreshness(observedAt: string, nowMs: number): string {
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs) || !Number.isFinite(nowMs)) return `read ${observedAt}`;
  const ageMs = nowMs - observedMs;
  const stale = ageMs > QUOTA_STALE_MS ? ', stale' : '';
  return `read ${observedAt} (${formatAge(ageMs)}${stale})`;
}

function accountDisplayReason(account: QuotaAccountReport): string | null {
  if (account.reason !== null) return account.reason;
  if (account.state !== 'unknown') return null;
  const windowReasons = [...new Set(account.windows.filter(w => w.state === 'unknown' && w.reason !== null).map(w => w.reason!))];
  return windowReasons.length > 0 ? windowReasons.join('; ') : 'no quota reading';
}

/** One line per account. */
export function formatQuotaReport(report: QuotaReport): string {
  const nowMs = Date.parse(report.read_at);
  return report.accounts.map(account => {
    const parts = [`${account.account}: ${account.state}`];
    const reason = accountDisplayReason(account);
    if (reason !== null) parts.push(reason);
    if (account.windows.length) parts.push(account.windows.map(window => formatWindow(window, nowMs)).join('; '));
    const credits = account.codex?.credits;
    if (credits) parts.push(`credits ${credits.unlimited ? 'unlimited' : credits.balance ?? 'no balance'}`);
    if (account.observed_at !== null) parts.push(formatObservedFreshness(account.observed_at, nowMs));
    return parts.join(' | ');
  }).join('\n');
}
