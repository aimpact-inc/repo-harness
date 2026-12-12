import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { lifecycleIndexPath } from '../../src/effects/board/board-snapshot/lifecycle-index';
import { readCodexQuota, readQuotaReport } from '../../src/effects/board/quota';
import { quotaCachePath } from '../../src/effects/board/seats-dispatch/quota-cache';
import { quotaCheckedSeat } from '../../src/cli/commands/seats-runtime';
import { isWaitingShellForeground, PI_SEAT_STARTUP_TIMEOUT_MS } from '../../src/core/board/seats-dispatch/pi-seat-startup';
import { waitForPiSeatStartup } from '../../src/effects/board/seats-dispatch/pi-seat-startup';
import { HERDR_CORE_TIMEOUT_MS, HerdrCoreError, type HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { seatTabLaunch } from '../../src/cli/commands/seats-launch';
import { SeatProviderUnavailableError, seatLaunch, seatResetLaunch } from '../../src/cli/commands/seats';
import { commitAll, initGitRepo } from '../helpers/repo-fixture';
import {
  AGY_QUOTA_DISABLED_REASON,
  buildQuotaReport,
  accountExhaustedResetAt,
  classifyQuotaReading,
  decodeAgyUsage,
  decodeClaudeQuotaCapture,
  decodeCodexRateLimitsResult,
  decodeGoogleAiUltraExhaustionMark,
  decodeQuotaReport,
  formatQuotaReport,
  googleAiUltraQuotaReading,
  parseCalendarInstant,
  QUOTA_CACHE_TTL_MS,
  QUOTA_STALE_MS,
  unknownQuotaReading,
  type QuotaReport,
} from '../../src/core/board/seats-dispatch/quota';
import { applySeatOverrides, type SeatOverridesV1 } from '../../src/core/board/seats-dispatch/seat-overrides';
import { effectiveSeatConfig, formatSeatModes, formatSeatRoutes, rankWorkerPoolFallback, seatAccount, seatAccountQuotas, seatState, selectSeatRoute, workerQuotaEligible, type SeatAccountQuotas } from '../../src/core/board/seats-dispatch/seat-routing';
import { modelFamily } from '../../src/core/review/model-family';
import { AGY_HYDROGEN_VARIANTS, LOGICAL_MODEL_IDS, MODEL_CATALOG, catalogEntry, catalogModelIds, isCatalogModelPermittedOnSeat, resolveCatalogRoute } from '../../src/core/board/model-catalog';
import { SHIPPED_MODEL_IDS } from '../../src/core/board/recommended-models';
import { SEAT_POOL_REASONS, buildSeatPool, decodeSeatPool, emptySeatPoolProbe, seatRuntimeBlock, type SeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { DEFAULT_SEATS_CONFIG, NATIVE_SEATS_PRESET, decodeSeatsConfig, defaultSeatsConfig, seatModelShapeValid, type CodexCreditMode, type SeatConfigV1 } from '../../src/core/board/seats-settings';
import { agyCatalogScript, type AgyCatalogFixture } from '../helpers/agy-cli-fixture';

const ROOT = join(import.meta.dir, '../..');
const CLI = join(ROOT, 'src/cli/index.ts');
const HOOK_ENTRY = join(ROOT, 'src/cli/hook-entry.ts');
const NOW = Date.parse('2026-11-04T12:00:00.000Z');
const HOUR = 3_600_000;
const fixtures: string[] = [];

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A seven_day window `resetsInHours` before its reset with `used` percent used: elapsed = 100 × (1 − h/168). */
function claude(windows: Record<string, unknown>, observedAt = new Date(NOW).toISOString()) {
  return classifyQuotaReading(decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: windows }), NOW);
}
const week = (used: number, resetsInHours: number) => ({ used_percentage: used, resets_at: (NOW + resetsInHours * HOUR) / 1000 });

const PI_GEMINI_SEATS = {
  ...DEFAULT_SEATS_CONFIG,
  advisor: { runtime: 'pi' as const, model: 'google-ai-ultra/gemini-4-neon', advisor_model: null, effort: 'xhigh', tools: ['mcp', 'net', 'read', 'shell'] as const, fleet: ['deep-reasoner', 'explorer'] as const },
  'worker-neon': { runtime: 'pi' as const, model: 'google-ai-ultra/gemini-4-neon', advisor_model: null, effort: 'high', tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: ['explorer'] as const },
  'worker-neon-deep': { runtime: 'pi' as const, model: 'google-ai-ultra/gemini-4-neon', advisor_model: null, effort: 'xhigh', tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: ['explorer'] as const },
  'worker-light': { runtime: 'pi' as const, model: 'zai/glm-5.3-flash', advisor_model: null, effort: null, tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] as const },
};

describe('seat quota routing', () => {
  test('classifies the native agy usage pools and routes a Claude-model seat on agy_other', () => {
    const observedAt = '2026-12-02T05:45:00Z';
    const usage = [
      'Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-08T06:06:03Z',
      'Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-02T08:28:02Z',
      'Claude and GPT models\tWeekly Limit Remaining\t22%\t2026-12-06T09:02:27Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');
    const readings = decodeAgyUsage(usage, observedAt);
    expect(readings).not.toBeNull();
    const report = decodeQuotaReport(buildQuotaReport(Object.values(readings!), Date.parse(observedAt)));
    expect(report.accounts).toMatchObject([
      { account: 'agy_gemini', source: 'agy_usage', state: 'normal' },
      { account: 'agy_other', source: 'agy_usage', windows: [
        { window: 'weekly', used_percent: 78, resets_at: '2026-12-06T09:02:27.000Z' },
        { window: '5h', used_percent: 0, resets_at: null, pace: null, state: 'normal' },
      ] },
    ]);
    const seat = { ...NATIVE_SEATS_PRESET['worker-neon'], model: 'claude-opus-5-5-high' };
    const quota = seatAccountQuotas(report.accounts, NATIVE_SEATS_PRESET.routing);
    expect(seatAccount(seat)).toBe('agy_other');
    expect(quota.agy_other.remaining).toBe(22);
    expect(seatState('worker-deep', seat, quota)).toBe(quota.agy_other.state);
  });
  test('an exhausted agy five-hour window keeps its reset when its weekly row is missing', () => {
    const observedAt = new Date(NOW).toISOString();
    const resetsAt = new Date(NOW + 2 * HOUR).toISOString();
    const usage = ['Gemini Models', 'Claude and GPT models']
      .map(pool => `${pool}\tFive Hour Limit Remaining\t0%\t${resetsAt}`).join('\n');
    const report = buildQuotaReport(Object.values(decodeAgyUsage(usage, observedAt)!), NOW);
    expect(report.accounts.map(account => account.account)).toEqual(['agy_gemini', 'agy_other']);
    for (const account of report.accounts) {
      expect(account).toMatchObject({ state: 'exhausted', windows: [
        { window: '5h', used_percent: 100, state: 'exhausted', resets_at: resetsAt },
        { window: 'weekly', state: 'unknown', used_percent: null, resets_at: null },
      ] });
      expect(accountExhaustedResetAt(account, NOW)).toBe(resetsAt);
    }
    const seats = DEFAULT_SEATS_CONFIG;
    const quota = seatAccountQuotas([claude({ seven_day: week(90, 84) }), ...report.accounts], seats.routing);
    expect(selectSeatRoute('frontend', seats, quota).id).toBeNull();
  });

  test.each([
    [80, 'normal', 'worker-opus', false],
    [81, 'saving', 'worker-neon', true],
    [95, 'saving', 'worker-neon', true],
  ] as const)('Claude %s%% used derives %s', (used, mode, frontend, reserved) => {
    const seats = { ...DEFAULT_SEATS_CONFIG, orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, model: 'sonnet', effort: 'low' } };
    const account = claude({ seven_day: week(used, 84) });
    const quota = seatAccountQuotas([account], seats.routing);
    // All three readings are pace-based tight or exhausted. Only the remaining threshold reserves Claude.
    expect(quota.claude.mode).toBe(mode);
    const lines = formatSeatRoutes(seats, quota).split('\n');
    expect(selectSeatRoute('important_deep', seats, quota).id).toBe(reserved ? 'worker-neon-deep' : 'worker-opus');
    expect(selectSeatRoute('important_fast', seats, quota).id).toBe(reserved ? 'worker' : 'worker-opus');
    expect(selectSeatRoute('frontend', seats, quota).id).toBe(frontend);
    expect(lines).toContain(reserved ? `explorer: haiku high (claude ${account.state === 'exhausted' ? 'exhausted' : mode}; pass model haiku when you call the explorer)` : 'explorer: default');
    expect(effectiveSeatConfig('advisor', DEFAULT_SEATS_CONFIG, quota)).toEqual(DEFAULT_SEATS_CONFIG.advisor);
    expect(effectiveSeatConfig('orchestrator', seats, quota)).toEqual(reserved
      ? { ...seats.orchestrator, model: 'opus', effort: 'high' } : seats.orchestrator);
    if (reserved) expect(lines).toContain(`reviewer: none (claude ${account.state}, reserved for advisor and orchestrator)`);
    expect(lines.some(line => line.includes('fallback'))).toBe(false);
  });

  test.each([81, 95])('native Antigravity stays unknown and unreserved while Claude is at %s%% used', used => {
    const seats = { ...DEFAULT_SEATS_CONFIG, advisor: NATIVE_SEATS_PRESET.advisor,
      'worker-neon': NATIVE_SEATS_PRESET['worker-neon'], 'worker-neon-deep': NATIVE_SEATS_PRESET['worker-neon-deep'] };
    const agyUnknown = classifyQuotaReading(unknownQuotaReading('agy_gemini', AGY_QUOTA_DISABLED_REASON), NOW);
    const codexNormal = classifyQuotaReading(decodeCodexRateLimitsResult({
      rateLimits: { primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 } },
    }, new Date(NOW).toISOString()), NOW);
    const codexExhausted = classifyQuotaReading(decodeCodexRateLimitsResult({
      rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 } },
    }, new Date(NOW).toISOString()), NOW);
    const withCodex = seatAccountQuotas([claude({ seven_day: week(used, 84) }), agyUnknown, codexNormal], seats.routing);
    expect(withCodex.agy_gemini).toEqual({ state: 'unknown', remaining: null, pace: null, weekly_state: 'unknown', five_hour_state: 'absent' });
    // Known-state eligible seats precede unknown-state native agy seats; *_deep excludes worker (gpt-6.2-sol) and routes to Tier-S worker-neon-deep.
    expect(selectSeatRoute('important_deep', seats, withCodex).id).toBe('worker-neon-deep');
    expect(selectSeatRoute('important_fast', seats, withCodex).id).toBe('worker');
    expect(selectSeatRoute('simple_deep', seats, withCodex).id).toBe('worker-neon-deep');
    expect(selectSeatRoute('frontend', seats, withCodex).id).toBe('worker-neon');
    expect(effectiveSeatConfig('advisor', seats, withCodex)).toEqual(seats.advisor);
    const onlyAgyEligible = seatAccountQuotas([claude({ seven_day: week(used, 84) }), agyUnknown, codexExhausted], seats.routing);
    expect(selectSeatRoute('important_deep', seats, onlyAgyEligible).id).toBe('worker-neon-deep');
    expect(selectSeatRoute('important_deep', seats, onlyAgyEligible, seat => seat !== seats['worker-neon-deep']).id).toBeNull();
    expect(selectSeatRoute('important_deep', seats, onlyAgyEligible, undefined, id => id === 'worker-neon-deep' ? 'model unavailable' : null).id).toBeNull();
    expect(selectSeatRoute('simple_deep', seats, onlyAgyEligible).id).toBe('worker-neon-deep');
    expect(selectSeatRoute('frontend', seats, onlyAgyEligible).id).toBe('worker-neon');
  });

  test('google-ai-ultra Neon waits behind eligible known accounts and stays eligible with native agy unknown', () => {
    const base = PI_GEMINI_SEATS;
    const seats = { ...base, routing: { ...base.routing, frontend: ['worker-neon', 'worker-opus'] as const } };
    const nativeAgy = classifyQuotaReading(unknownQuotaReading('agy_gemini', AGY_QUOTA_DISABLED_REASON), NOW);
    const withClaude = (used: number) => seatAccountQuotas([nativeAgy, claude({ seven_day: week(used, 84) })], seats.routing);
    expect(selectSeatRoute('frontend', seats, withClaude(10)).id).toBe('worker-opus');
    expect(selectSeatRoute('frontend', seats, withClaude(95))).toMatchObject({ id: 'worker-neon', seat: seats['worker-neon'] });
    const unavailable = { ...seats, routing: { ...seats.routing, unavailable_pi_providers: ['google-ai-ultra'] } };
    expect(selectSeatRoute('frontend', unavailable, withClaude(95)).id).toBeNull();
  });

  test('left-to-right routing evaluates routes without jumping to worker-light and reports missing seats', () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-light': null,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_fast: ['worker-opus', 'worker-neon', 'worker'] as const, simple_fast: ['worker'] as const } };
    const quota = seatAccountQuotas([claude({ seven_day: week(81, 84) })], seats.routing);
    const lines = formatSeatRoutes(seats, quota).split('\n');
    expect(lines).toContain('route important_deep: worker-neon-deep (agy gemini-4-neon-xhigh; agy_gemini unknown); skipped worker-opus: claude tight, reserved for advisor and orchestrator');
    expect(lines).toContain('route important_fast: worker-neon (agy gemini-4-neon-high; agy_gemini unknown); skipped worker-opus: claude tight, reserved for advisor and orchestrator');
    const claudeOnly = { ...seats, routing: { ...seats.routing, frontend: ['worker-opus'] as const } };
    expect(selectSeatRoute('frontend', claudeOnly, quota).line)
      .toBe('route frontend: none (claude tight, reserved for advisor and orchestrator; frontend waits for claude)');
  });

  test('saving reads an important route without a Claude-account seat as stored (#2679)', () => {
    const pi: SeatConfigV1 = { ...PI_GEMINI_SEATS['worker-light'], model: 'example-provider/custom-model', effort: 'high' };
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-opus': pi, 'worker-light': null,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_fast: ['worker-opus', 'worker-neon', 'worker'] as const, simple_fast: ['worker'] as const } };
    const lines = formatSeatRoutes(seats, seatAccountQuotas([claude({ seven_day: week(95, 84) })], seats.routing)).split('\n');
    expect(lines).toContain('route important_deep: worker-opus (pi seats.worker-opus.model high; no quota data)');
    expect(lines).toContain('route important_fast: worker-opus (pi seats.worker-opus.model high; no quota data)');
  });

  test('routing skips a Pi seat on an owner-listed unavailable provider and names it (#2769)', () => {
    const pi: SeatConfigV1 = { ...PI_GEMINI_SEATS['worker-light'], model: 'magpie/zcode/GLM-5.4', effort: 'high' };
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-deep': DEFAULT_SEATS_CONFIG.worker, 'worker-opus': pi, 'worker-light': pi,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, unavailable_pi_providers: ['magpie/zcode'],
        important_deep: ['worker-opus', 'worker-deep'] as const, important_fast: ['worker-light'] as const } };
    const lines = formatSeatRoutes(seats, seatAccountQuotas([claude({ seven_day: week(95, 84) })], seats.routing)).split('\n');
    expect(lines.filter(line => line.startsWith('route important_'))).toEqual([
      'route important_deep: worker-deep (codex gpt-6.2-sol high; chatgpt unknown); skipped worker-opus: pi provider magpie/zcode unavailable',
      'route important_fast: none (pi provider magpie/zcode unavailable)',
    ]);
  });

  test('a listed provider matches only at a / boundary, and a Pi seat without a model is unavailable while the list is set (#2769)', () => {
    const pi = (model: string | null): SeatConfigV1 => ({ ...PI_GEMINI_SEATS['worker-light'], model });
    const review = { ...pi(null), tools: DEFAULT_SEATS_CONFIG.reviewer.tools };
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-deep': pi('magpie/cursorx/m'), 'worker-neon-deep': pi('magpie/cursorx/m'), worker: pi(null), 'worker-light': pi(null),
      gatekeeper: review, reviewer: review, advisor: { ...pi(null), tools: DEFAULT_SEATS_CONFIG.advisor.tools, fleet: DEFAULT_SEATS_CONFIG.advisor.fleet },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, simple_deep: ['worker-neon-deep', 'worker-deep'] as const, unavailable_pi_providers: ['magpie/cursor'] } };
    const unknown = 'pi default provider unknown: give the seat an explicit model or empty seats.routing.unavailable_pi_providers';
    const lines = formatSeatRoutes(seats, seatAccountQuotas([claude({ seven_day: week(10, 84) })], seats.routing)).split('\n');
    expect(lines.filter(line => /^(route simple_|gatekeeper:|reviewer:|advisor:)/u.test(line))).toEqual([
      'route simple_deep: worker-neon-deep (pi seats.worker-neon-deep.model; no quota data)',
      `route simple_fast: none (${unknown})`,
      `gatekeeper: none (${unknown})`, `reviewer: none (${unknown})`, `advisor: none (${unknown})`,
    ]);
    const empty = { ...seats, routing: { ...seats.routing, unavailable_pi_providers: [] } };
    expect(formatSeatRoutes(empty, seatAccountQuotas([claude({ seven_day: week(10, 84) })], empty.routing))).toContain('reviewer: reviewer (pi default)');
  });

  test.each([10, 50, 51, 90])('Codex %s%% used preserves configured seat models and efforts', used => {
    const account = classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
    } }, new Date(NOW).toISOString()), NOW);
    const seats = { ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'pi' as const, model: 'magpie/codex/gpt-6-astra', effort: null },
      reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi' as const, model: 'magpie/codex/gpt-6.1-sol', effort: 'medium' },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, simple_fast: ['worker'] as const } };
    const quota = seatAccountQuotas([account], seats.routing);
    expect(quota.chatgpt.mode).toBe('normal');
    for (const id of ['worker', 'worker-deep', 'worker-light', 'gatekeeper', 'reviewer', 'advisor'] as const)
      expect(effectiveSeatConfig(id, seats, quota)).toEqual(seats[id]);
    expect(formatSeatModes(seats, quota)).toContain(`codex mode: normal (${100 - used}% left)`);
    expect(formatSeatRoutes(seats, quota)).toContain(`route simple_fast: worker (codex ${seats.worker.model} high`);
  });

  test.each([
    [50, 'hyper', 'claude mode: hyper (50% left >= 50%)', 'fable'],
    [49, 'normal', 'claude mode: normal (49% left >= 20% and < 50%)', 'opus'],
  ] as const)('Claude %s%% left derives %s; only hyper gives a Claude advisor its config entry (#2633)', (left, mode, modeLine, advisor) => {
    const seats = { ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'claude' as const, model: 'fable', effort: 'high', tools: ['mcp', 'net', 'read', 'shell'] as const } };
    const quota = seatAccountQuotas([claude({ seven_day: week(100 - left, 84) })], seats.routing);
    expect(quota.claude.mode).toBe(mode);
    expect(formatSeatModes(seats, quota).split('\n')[0]).toBe(modeLine);
    const lines = formatSeatRoutes(seats, quota).split('\n');
    expect(lines.at(-1)).toBe(`advisor: advisor (claude ${advisor} high)`);
    // The orchestrator entry and the worker routes do not change with hyper.
    expect(effectiveSeatConfig('orchestrator', seats, quota)).toEqual(seats.orchestrator);
    expect(lines.find(line => line.startsWith('route important_deep:'))).toStartWith('route important_deep: worker-opus (claude opus high');
  });

  test.each([10, 81])('native agy and google-ai-ultra Carbon advisors keep their configured model when agy_gemini is unknown (Claude %s%% used)', (claudeUsed) => {
    const advisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'pi' as const, model: 'google-ai-ultra/gemini-4-carbon', effort: 'medium' };
    const seats = { ...DEFAULT_SEATS_CONFIG, advisor };
    const gemini = classifyQuotaReading(unknownQuotaReading('agy_gemini', AGY_QUOTA_DISABLED_REASON), NOW);
    const quota = seatAccountQuotas([gemini, claude({ seven_day: week(claudeUsed, 84) })], seats.routing);
    expect(effectiveSeatConfig('advisor', seats, quota)).toEqual(advisor);
    const other = { ...advisor, model: 'magpie/codex/gpt-6-astra' };
    expect(effectiveSeatConfig('advisor', { ...seats, advisor: other }, quota)).toEqual(other);
    const nativeCarbon = { ...NATIVE_SEATS_PRESET.advisor, model: 'gemini-4-carbon-high', effort: 'high' };
    expect(effectiveSeatConfig('advisor', { ...seats, advisor: nativeCarbon }, quota)).toEqual(nativeCarbon);
    const nativeCarbonXhigh = { ...NATIVE_SEATS_PRESET.advisor, model: 'gemini-4-carbon-xhigh', effort: 'xhigh' };
    expect(effectiveSeatConfig('advisor', { ...seats, advisor: nativeCarbonXhigh }, quota)).toEqual(nativeCarbonXhigh);
    const nativeOther = { ...nativeCarbon, model: 'claude-opus-5-5-high' };
    expect(effectiveSeatConfig('advisor', { ...seats, advisor: nativeOther }, quota)).toEqual(nativeOther);
  });

  test('model-catalog maps logical lines to Native/google-ai-ultra/Magpie routes, quota accounts, and permitted planes', () => {
    expect(LOGICAL_MODEL_IDS).toContain('hydrogen');
    expect(resolveCatalogRoute('hydrogen', 'native')).toEqual({ runtime: 'agy', model: 'gemini-4-hydrogen-high', effort: null });
    expect(NATIVE_SEATS_PRESET['worker-light']?.model).toBe('gemini-4-hydrogen-high');
    expect(AGY_HYDROGEN_VARIANTS.map(entry => entry.model)).toEqual(['low', 'medium', 'high', 'xhigh'].map(effort => `gemini-4-hydrogen-${effort}`));
    expect(resolveCatalogRoute('hydrogen', 'google-ai-ultra')).toEqual({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-hydrogen', effort: 'high' });
    expect(resolveCatalogRoute('hydrogen', 'magpie')).toBeNull();
    expect(resolveCatalogRoute('carbon', 'google-ai-ultra')).toEqual({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-carbon', effort: 'high' });
    expect(resolveCatalogRoute('neon', 'google-ai-ultra')).toEqual({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'xhigh' });
    for (const noMagpie of ['opus', 'agy-opus', 'fable', 'haiku', 'carbon', 'neon', 'hydrogen'] as const) {
      expect(resolveCatalogRoute(noMagpie, 'magpie')).toBeNull();
    }
    expect(catalogEntry('sol', 'magpie')).toEqual({ runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol' });
    expect(isCatalogModelPermittedOnSeat('worker', catalogEntry('sol', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('worker-deep', catalogEntry('sol', 'native'))).toBe(false);
    expect(isCatalogModelPermittedOnSeat('worker-deep', catalogEntry('sol', 'magpie'))).toBe(false);
    expect(DEFAULT_SEATS_CONFIG.worker).toMatchObject({ runtime: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    expect(NATIVE_SEATS_PRESET.worker).toMatchObject({ runtime: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    for (const retired of ['gpt-6.1-terra', 'magpie/codex/gpt-6.1-terra']) {
      expect(catalogModelIds().has(retired)).toBe(false);
      expect(SHIPPED_MODEL_IDS.has(retired)).toBe(true);
    }
    expect(seatAccount({ runtime: 'agy', model: 'gemini-4-hydrogen-high' })).toBe('agy_gemini');
    expect(seatAccount({ runtime: 'agy', model: 'claude-opus-5-5-high' })).toBe('agy_other');
    expect(seatAccount({ runtime: 'agy', model: 'gpt-oss-120b-medium' })).toBe('agy_other');
    expect(seatAccount({ runtime: 'agy', model: null })).toBeNull();
    expect(seatAccount({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-hydrogen' })).toBe('google_ai_ultra');
    expect(SHIPPED_MODEL_IDS.has('gemini-4-hydrogen-high')).toBe(true);
    expect(SHIPPED_MODEL_IDS.has('google-ai-ultra/gemini-4-hydrogen')).toBe(true);
    expect(isCatalogModelPermittedOnSeat('worker', catalogEntry('astra', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('worker-deep', catalogEntry('astra', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('worker', catalogEntry('astra', 'magpie'))).toBe(false);
    expect(isCatalogModelPermittedOnSeat('council', catalogEntry('astra', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('council', catalogEntry('fable', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('council', catalogEntry('carbon', 'google-ai-ultra'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('council', catalogEntry('neon', 'google-ai-ultra'))).toBe(false);
    expect(isCatalogModelPermittedOnSeat('council', catalogEntry('opus', 'native'))).toBe(false);
    expect(isCatalogModelPermittedOnSeat('worker-light', catalogEntry('hydrogen', 'native'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('worker-neon-deep', catalogEntry('neon', 'google-ai-ultra'))).toBe(true);
    expect(isCatalogModelPermittedOnSeat('reviewer', catalogEntry('glm-5.4', 'magpie'))).toBe(true);
    expect(MODEL_CATALOG.astra.planes).toEqual(['council']);
    expect(MODEL_CATALOG.opus.magpie).toBeNull();
    expect(MODEL_CATALOG.opus.native).toEqual({ runtime: 'claude', model: 'opus', effort: 'high' });
    // Native-route Pi model validation (#3970).
    expect(seatModelShapeValid('pi', 'google-ai-ultra/gemini-4-neon')).toBe(true);
    expect(seatModelShapeValid('pi', 'magpie/codex/gpt-6.2-sol')).toBe(true);
    expect(seatModelShapeValid('pi', 'magpie/group/deepseek-v4.1-flash')).toBe(true);
    for (const forbidden of ['magpie/anthropic/claude-opus-4-6', 'magpie/google/gemini-4-neon', 'openrouter/anthropic/claude-sonnet-5', 'gemini-app/gemini-neon', 'antigravity/gemini-4-neon', 'google-ai-ultra/extra/gemini-4-neon']) {
      expect(seatModelShapeValid('pi', forbidden)).toBe(false);
    }
  });

  test('Claude Bedrock IDs stay in the Anthropic family and cannot be used through Pi', () => {
    for (const location of ['', 'au.', 'ca.', 'eu.', 'global.', 'in.', 'jp.', 'us.']) {
      const model = `amazon-bedrock/${location}anthropic.claude-opus-5-5`;
      expect(modelFamily(model)).toBe('anthropic');
      expect(seatModelShapeValid('pi', model)).toBe(false);
    }
  });

  test('owner seat overrides distinguish mapped quota accounts from untracked custom providers (#3641)', () => {
    const claudeExhausted = claude({ seven_day: week(97, 84) });
    const codexExhausted = classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent: 97, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
    } }, new Date(NOW).toISOString()), NOW);
    const agyUnknown = classifyQuotaReading(unknownQuotaReading('agy_gemini', AGY_QUOTA_DISABLED_REASON), NOW);

    // A native Antigravity override maps to agy_gemini (unavailable / unknown) rather than untracked.
    const mappedOverrides: SeatOverridesV1 = {
      'worker-opus': {
        runtime: 'agy', model: 'gemini-4-neon-high', effort: null,
        authorized_at: '2026-11-27T15:30:00.000Z', instruction: 'Owner authorized mapped provider',
      },
    };
    const mappedSeats = applySeatOverrides(DEFAULT_SEATS_CONFIG, mappedOverrides);
    expect(seatAccount(mappedSeats['worker-opus'])).toBe('agy_gemini');
    const mappedRoutes = formatSeatRoutes(mappedSeats, seatAccountQuotas([claudeExhausted, agyUnknown], mappedSeats.routing), mappedOverrides);
    expect(mappedRoutes).toContain('route frontend: worker-opus (agy gemini-4-neon-high; owner override; agy_gemini unknown)');

    // Group B: unmapped custom provider reports quota untracked, borrows no other provider quota, and triggers no automatic fallback.
    const unmappedOverrides: SeatOverridesV1 = {
      'worker-opus': {
        runtime: 'pi', model: 'example-provider/custom-model', effort: 'high',
        authorized_at: '2026-11-27T15:30:00.000Z', instruction: 'Owner authorized custom provider',
      },
      gatekeeper: {
        runtime: 'pi', model: 'example-provider/custom-model', effort: 'high',
        authorized_at: '2026-11-27T15:30:00.000Z', instruction: 'Owner authorized custom gatekeeper provider',
      },
    };
    const withFallback = { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': DEFAULT_SEATS_CONFIG['worker-light'] };
    const unmappedSeats = applySeatOverrides(withFallback, unmappedOverrides);
    expect(seatAccount(unmappedSeats['worker-opus'])).toBeNull();
    const unmappedQuota = seatAccountQuotas([claudeExhausted, codexExhausted], unmappedSeats.routing);
    const unmappedRoutes = formatSeatRoutes(unmappedSeats, unmappedQuota, unmappedOverrides);
    expect(unmappedRoutes).toContain('route frontend: worker-opus (pi seats.worker-opus.model high; owner override; quota untracked)');
    expect(unmappedRoutes).toContain('gatekeeper: gatekeeper (pi seats.gatekeeper.model high; owner override; quota untracked)');
    // Model family stays independent of provider overrides.
    expect(modelFamily('example-provider/custom-model')).toBeNull();
    expect(modelFamily('seats.worker-opus.model')).toBeNull();
  });

  test('unknown weekly quota has no derived mode; short-window exhaustion still stops Claude', () => {
    const quota = seatAccountQuotas([claude({ five_hour: week(97, 2) })], DEFAULT_SEATS_CONFIG.routing);
    expect(quota.claude).toMatchObject({ mode: 'unknown', state: 'exhausted', remaining: null });
    expect(formatSeatModes(DEFAULT_SEATS_CONFIG, quota)).toBe('claude mode: unknown (weekly quota unavailable)\ncodex mode: unknown (weekly quota unavailable)');
    expect(formatSeatRoutes(DEFAULT_SEATS_CONFIG, quota)).toContain('route frontend: worker-neon (agy gemini-4-neon-high; agy_gemini unknown); skipped worker-opus: claude exhausted, reserved for advisor and orchestrator');
    const missing = seatAccountQuotas([], DEFAULT_SEATS_CONFIG.routing);
    expect(formatSeatRoutes(DEFAULT_SEATS_CONFIG, missing)).toContain('worker-opus (claude opus high; claude unknown)');
  });

  test('configured thresholds decide modes while other windows keep their exhaustion stop', () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing,
      claude_saving_below_remaining: 60, claude_hyper_at_or_above_remaining: 40 } };
    const accounts = [claude({ seven_day: week(50, 84), five_hour: week(95, 2) }),
      classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
        primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
      } }, new Date(NOW).toISOString()), NOW)];
    const quota = seatAccountQuotas(accounts, seats.routing);
    // Saving wins below its own threshold, also at or above the Claude hyper threshold.
    expect(formatSeatModes(seats, quota)).toBe('claude mode: saving (50% left < 60%)\ncodex mode: normal (60% left)');
    expect(formatSeatRoutes(seats, quota)).toContain('route frontend: worker-neon (agy gemini-4-neon-high; agy_gemini unknown); skipped worker-opus: claude exhausted, reserved for advisor and orchestrator');
  });

  test.each([
    [undefined, 10, 'worker-deep'], [undefined, 97, 'worker-opus'], [30, 97, 'worker-opus'], [undefined, 80, 'worker-deep'],
  ])('ordered routing with Claude used %s and Codex used %s selects %s', (used, codexUsed, selected) => {
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-deep': DEFAULT_SEATS_CONFIG.worker,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_deep: ['worker-opus', 'worker-deep'] as const } };
    const accounts = [claude(used === undefined ? {} : { seven_day: week(used, 84) }),
      classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
        primary: { usedPercent: codexUsed, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
      } }, new Date(NOW).toISOString()), NOW)];
    const routes = formatSeatRoutes(seats, seatAccountQuotas(accounts, seats.routing));
    expect(routes).toContain(`route important_deep: ${selected} (`);
    if (codexUsed >= 95) expect(routes).toContain('gatekeeper: none (chatgpt exhausted)');
  });

  test('an exhausted gatekeeper account routes the gatekeeper to a configured fallback; a normal account keeps the gatekeeper', () => {
    const codex = (used: number) => classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
    } }, new Date(NOW).toISOString()), NOW);
    const pi: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: null };
    const line = (fallback: SeatConfigV1 | null, codexUsed: number, claudeUsed = 10) => {
      const seats = { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': fallback };
      const quota = seatAccountQuotas([codex(codexUsed), claude({ seven_day: week(claudeUsed, 84) })], seats.routing);
      return formatSeatRoutes(seats, quota).split('\n').find(entry => entry.startsWith('gatekeeper:'));
    };
    expect(line(pi, 97)).toBe('gatekeeper: gatekeeper-fallback (pi magpie/group/deepseek-v4.1-flash; gatekeeper: chatgpt exhausted)');
    expect(line(null, 97)).toBe('gatekeeper: none (chatgpt exhausted)');
    expect(line(DEFAULT_SEATS_CONFIG.reviewer, 97, 97)).toBe('gatekeeper: none (chatgpt exhausted; gatekeeper-fallback: claude exhausted, reserved for advisor and orchestrator)');
    expect(line(pi, 40)).toBe(line(null, 40));
    const routes = formatSeatRoutes(DEFAULT_SEATS_CONFIG, seatAccountQuotas([codex(10)], DEFAULT_SEATS_CONFIG.routing)).split('\n');
    expect(routes.some(entry => entry.startsWith('gatekeeper-deep:'))).toBe(false);
  });

  test('the credit mode admits the seats it names on an exhausted ChatGPT account with credits at or above the floor', () => {
    const codex = (credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null, reached: string | null = null, used = 95) => classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 }, credits, rateLimitReachedType: reached,
    } }, new Date(NOW).toISOString()), NOW);
    const funded = { hasCredits: true, unlimited: false, balance: '34410.83' };
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-deep': DEFAULT_SEATS_CONFIG.worker,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_deep: ['worker-opus', 'worker-deep'] as const, simple_fast: ['worker'] as const } };
    const routes = (account: ReturnType<typeof codex>, codex_credit_mode: CodexCreditMode, codex_credit_floor = 0) =>
      formatSeatRoutes(seats, seatAccountQuotas([account], { ...seats.routing, codex_credit_mode, codex_credit_floor }));
    const writer = 'route important_deep: worker-deep (codex gpt-6.2-sol high; chatgpt exhausted, on credits, pace +45)';
    const gatekeeper = 'gatekeeper: gatekeeper (codex gpt-6.2-sol high; chatgpt exhausted, on credits)';
    expect(routes(codex(funded), 'off')).toContain('route important_deep: worker-opus (claude opus high; claude unknown); skipped worker-deep: chatgpt exhausted');
    expect(routes(codex(funded), 'off')).toContain('gatekeeper: none (chatgpt exhausted)');
    const review = routes(codex(funded), 'review');
    expect(review).toContain(gatekeeper);
    expect(review).toContain('route important_deep: worker-opus (claude opus high; claude unknown); skipped worker-deep: chatgpt exhausted');
    expect(review).toContain('route simple_fast: none (chatgpt exhausted)');
    for (const line of [writer, gatekeeper]) expect(routes(codex(funded), 'all'), line).toContain(line);
    expect(routes(codex(funded, 'rate_limit_reached'), 'review')).toContain(gatekeeper);
    expect(routes(codex({ hasCredits: false, unlimited: false, balance: '0' }), 'all')).toContain('gatekeeper: none (chatgpt exhausted)');
    expect(routes(codex({ hasCredits: false, unlimited: true, balance: null }), 'all', 2000)).toContain(gatekeeper);
    expect(routes(codex({ hasCredits: true, unlimited: false, balance: null }), 'all', 0)).toBe(routes(codex(funded), 'off'));
    expect(routes(codex(funded), 'all', 34410.83)).toContain(gatekeeper);
    expect(routes(codex(funded), 'all', 34411)).toBe(routes(codex(funded), 'off'));
    expect(routes(codex(funded, null, 40), 'all')).toBe(routes(codex(funded, null, 40), 'off'));
    expect(seatAccountQuotas([codex(funded, 'rate_limit_reached')], { ...seats.routing, codex_credit_mode: 'review' }).chatgpt)
      .toMatchObject({ state: 'exhausted', credits: 'review' });
  });

  test('ranks worker candidates by quota state (surplus > normal > tight), weekly pace, and running workers without remaining/hours distortion (#3972)', () => {
    const observedAt = new Date(NOW).toISOString();
    const codexAccount = (weeklyUsed: number, weeklyResetHours: number, fiveHourUsed = 10, fiveHourResetHours = 4, exhaustionLine?: number) =>
      classifyQuotaReading(decodeCodexRateLimitsResult({
        rateLimits: {
          primary: { usedPercent: fiveHourUsed, windowDurationMins: 300, resetsAt: Math.round((NOW + fiveHourResetHours * HOUR) / 1000) },
          secondary: { usedPercent: weeklyUsed, windowDurationMins: 10_080, resetsAt: Math.round((NOW + weeklyResetHours * HOUR) / 1000) },
        },
      }, observedAt), NOW, exhaustionLine);
    const agyUsage = (geminiRem: number, geminiHours: number, otherRem: number, otherHours: number, gemini5hRem = 95, other5hRem = 100) => {
      const rows = [
        `Gemini Models\tWeekly Limit Remaining\t${geminiRem}%\t${new Date(NOW + geminiHours * HOUR).toISOString()}`,
        `Gemini Models\tFive Hour Limit Remaining\t${gemini5hRem}%\t${new Date(NOW + 4 * HOUR).toISOString()}`,
        `Claude and GPT models\tWeekly Limit Remaining\t${otherRem}%\t${new Date(NOW + otherHours * HOUR).toISOString()}`,
        `Claude and GPT models\tFive Hour Limit Remaining\t${other5hRem}%\t1970-01-01T00:00:00Z`,
      ].join('\n');
      return Object.values(decodeAgyUsage(rows, observedAt)!).map(reading => classifyQuotaReading(reading, NOW));
    };

    // Plan's 3-account example using user-configured custom + built-in seats (list order puts tight first, surplus last).
    // Codex has weekly surplus (-64.3) with a healthy normal 5h window; agy_gemini is normal (-16); agy_other is tight (12% left, +38).
    const workerAgyClaude: SeatConfigV1 = {
      runtime: 'agy', model: 'claude-opus-5-5-high', advisor_model: null, effort: null,
      tools: ['edit', 'gh', 'net', 'read', 'shell'], fleet: [],
    };
    const seats = {
      ...NATIVE_SEATS_PRESET,
      'worker-deep': NATIVE_SEATS_PRESET.worker,
      custom: { 'worker-agy-claude': workerAgyClaude },
      routing: {
        ...NATIVE_SEATS_PRESET.routing,
        important_deep: ['worker-agy-claude', 'worker-neon-deep', 'worker-deep'] as const,
      },
    };
    const threeAccountQuota = seatAccountQuotas(
      [codexAccount(25, 18), ...agyUsage(66, 84, 12, 84)],
      seats.routing,
    );
    expect(threeAccountQuota.chatgpt).toMatchObject({ state: 'normal', weekly_state: 'surplus', five_hour_state: 'normal', pace: -64.3 });
    expect(threeAccountQuota.agy_gemini).toMatchObject({ state: 'normal', weekly_state: 'normal', pace: -16 });
    expect(threeAccountQuota.agy_other).toMatchObject({ state: 'tight', weekly_state: 'tight', pace: 38 });

    const first = selectSeatRoute('important_deep', seats, threeAccountQuota);
    expect(first).toMatchObject({
      id: 'worker-deep',
      line: 'route important_deep: worker-deep (codex gpt-6.2-sol high; chatgpt surplus, pace -64.3)',
    });
    const withoutCodex = { ...seats, routing: { ...seats.routing, important_deep: ['worker-agy-claude', 'worker-neon-deep'] as const } };
    expect(selectSeatRoute('important_deep', withoutCodex, threeAccountQuota)).toMatchObject({
      id: 'worker-neon-deep',
      line: 'route important_deep: worker-neon-deep (agy gemini-4-neon-xhigh; agy_gemini normal, pace -16)',
    });
    const onlyTight = { ...seats, routing: { ...seats.routing, important_deep: ['worker-agy-claude'] as const } };
    expect(selectSeatRoute('important_deep', onlyTight, threeAccountQuota)).toMatchObject({
      id: 'worker-agy-claude',
      line: 'route important_deep: worker-agy-claude (agy claude-opus-5-5-high; agy_other tight, pace +38)',
    });

    // Running workers subtract headroom: 2 running on surplus chatgpt (effective load 1) yields to 0 running on normal agy_gemini (load 0),
    // while keeping tight agy_other behind healthy accounts.
    expect(selectSeatRoute('important_deep', seats, threeAccountQuota, undefined, undefined, undefined, undefined, { chatgpt: 2 })).toMatchObject({
      id: 'worker-neon-deep',
      line: 'route important_deep: worker-neon-deep (agy gemini-4-neon-xhigh; agy_gemini normal, pace -16, 0 running)',
    });

    // Near-reset near-empty case (2% left, 6 minutes to reset) must NOT rank first:
    // at default line 95 it is exhausted; at line 100 it is tight (pace -1.9), behind 70% left 10h (surplus, -64) and 70% left 84h (normal, -20).
    const nearResetSeats = {
      ...NATIVE_SEATS_PRESET,
      'worker-deep': NATIVE_SEATS_PRESET.worker,
      routing: { ...NATIVE_SEATS_PRESET.routing, important_deep: ['worker-opus', 'worker-neon-deep', 'worker-deep'] as const },
    };
    const nearEmptyLine100 = classifyQuotaReading(
      decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: { seven_day: week(98, 0.1) } }),
      NOW,
      100,
    );
    const healthySurplus = codexAccount(30, 10, 10, 4, 100);
    const healthyNormal = agyUsage(70, 84, 70, 84)[0]!;
    const line100Routing = { ...nearResetSeats.routing, exhausted_at_or_above_used: 100 };
    expect(selectSeatRoute('important_deep', nearResetSeats, seatAccountQuotas([nearEmptyLine100, healthySurplus, healthyNormal], line100Routing)).id).toBe('worker-deep');
    expect(selectSeatRoute('important_deep', { ...nearResetSeats, routing: { ...line100Routing, important_deep: ['worker-opus', 'worker-neon-deep'] as const } },
      seatAccountQuotas([nearEmptyLine100, healthyNormal], line100Routing)).id).toBe('worker-neon-deep');

    // Even when 16% left at 6 min to reset stays normal (pace -15.9), 70% left at 84h (normal, pace -20) still outranks it.
    const almostEmptyNormal = claude({ seven_day: week(84, 0.1) });
    expect(selectSeatRoute('important_deep', { ...nearResetSeats, routing: { ...nearResetSeats.routing, important_deep: ['worker-opus', 'worker-neon-deep'] as const } },
      seatAccountQuotas([almostEmptyNormal, healthyNormal], nearResetSeats.routing)).id).toBe('worker-neon-deep');
  });

  test('excludes 5-hour tight or exhausted accounts unless Codex credits cover usage, tiers no-quota-data seats below known accounts, and ranks pool fallback substitutes (#3972)', () => {
    const observedAt = new Date(NOW).toISOString();
    const codexWith5h = (fiveHourUsed: number, fiveHourHours: number, weeklyUsed: number, weeklyHours: number, creditRouting?: { codex_credit_mode: CodexCreditMode; codex_credit_floor: number }) => {
      const reading = decodeCodexRateLimitsResult({
        rateLimits: {
          primary: { usedPercent: fiveHourUsed, windowDurationMins: 300, resetsAt: Math.round((NOW + fiveHourHours * HOUR) / 1000) },
          secondary: { usedPercent: weeklyUsed, windowDurationMins: 10_080, resetsAt: Math.round((NOW + weeklyHours * HOUR) / 1000) },
          credits: { hasCredits: true, unlimited: false, balance: '50.00' },
        },
      }, observedAt);
      if (creditRouting !== undefined) reading.credit_routing = creditRouting;
      return classifyQuotaReading(reading, NOW);
    };
    const agyNormal = Object.values(decodeAgyUsage([
      `Gemini Models\tWeekly Limit Remaining\t65%\t${new Date(NOW + 84 * HOUR).toISOString()}`,
      `Gemini Models\tFive Hour Limit Remaining\t90%\t${new Date(NOW + 4 * HOUR).toISOString()}`,
      `Claude and GPT models\tWeekly Limit Remaining\t50%\t${new Date(NOW + 84 * HOUR).toISOString()}`,
      `Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z`,
    ].join('\n'), observedAt)!).map(reading => classifyQuotaReading(reading, NOW));

    const seats = {
      ...NATIVE_SEATS_PRESET,
      'worker-deep': NATIVE_SEATS_PRESET.worker,
      routing: { ...NATIVE_SEATS_PRESET.routing, simple_deep: ['worker-deep', 'worker-neon-deep'] as const },
    };

    // Weekly surplus (-64.3) with 5h tight (88% used -> <15% headroom) is excluded in favor of agy_gemini normal.
    const fiveHourHeadroomTight = seatAccountQuotas([codexWith5h(88, 2, 25, 18), ...agyNormal], seats.routing);
    expect(selectSeatRoute('simple_deep', seats, fiveHourHeadroomTight)).toMatchObject({
      id: 'worker-neon-deep',
      line: 'route simple_deep: worker-neon-deep (agy gemini-4-neon-xhigh; agy_gemini normal, pace -15); skipped worker-deep: chatgpt 5h tight',
    });

    // Pace-driven 5h tight (40% used at 10% elapsed -> pace +30 > 15) is also excluded, returning none when sole candidate.
    const fiveHourPaceTight = seatAccountQuotas([codexWith5h(40, 4.5, 25, 18)], seats.routing);
    const codexOnly = { ...seats, routing: { ...seats.routing, simple_deep: ['worker-deep'] as const } };
    expect(selectSeatRoute('simple_deep', codexOnly, fiveHourPaceTight)).toEqual({
      id: null,
      line: 'route simple_deep: none (chatgpt 5h tight)',
    });

    // When Codex credits cover usage (`codex_credit_mode: 'all'`), a tight or exhausted 5h window does not exclude ChatGPT.
    const allCreditsRouting = { ...seats.routing, codex_credit_mode: 'all' as const, codex_credit_floor: 10 };
    const creditCovered = seatAccountQuotas([codexWith5h(97, 2, 25, 18, allCreditsRouting)], allCreditsRouting);
    expect(selectSeatRoute('simple_deep', { ...codexOnly, routing: { ...allCreditsRouting, simple_deep: ['worker-deep'] as const } }, creditCovered).id).toBe('worker-deep');

    // Accounts with no quota data (GLM, DeepSeek, google-ai-ultra) rank below known surplus/normal;
    // unmetered API seats (GLM/DeepSeek) rank above unknown metered accounts (google-ai-ultra).
    const workerDeepseek: SeatConfigV1 = {
      runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', advisor_model: null, effort: null,
      tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [],
    };
    const workerUltra: SeatConfigV1 = {
      runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', advisor_model: null, effort: 'high',
      tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [],
    };
    const mixedSeats = {
      ...DEFAULT_SEATS_CONFIG,
      'worker-light': PI_GEMINI_SEATS['worker-light'],
      custom: { 'worker-ds': workerDeepseek, 'worker-ultra': workerUltra },
      routing: {
        ...DEFAULT_SEATS_CONFIG.routing,
        simple_fast: ['worker-light', 'worker-ds', 'worker-ultra', 'worker'] as const,
      },
    };
    const codexNormal = seatAccountQuotas([codexWith5h(10, 4, 30, 84)], mixedSeats.routing);
    expect(selectSeatRoute('simple_fast', mixedSeats, codexNormal)).toMatchObject({
      id: 'worker',
      line: 'route simple_fast: worker (codex gpt-6.2-sol high; chatgpt normal, pace -20)',
    });
    // Exclude chatgpt via 5h tight -> GLM (worker-light, unmetered) wins ahead of DeepSeek (list tiebreak) and google-ai-ultra (unknown).
    const codex5hTight = seatAccountQuotas([codexWith5h(88, 2, 30, 84)], mixedSeats.routing);
    expect(selectSeatRoute('simple_fast', mixedSeats, codex5hTight)).toMatchObject({
      id: 'worker-light',
      line: 'route simple_fast: worker-light (pi zai/glm-5.3-flash; no quota data); skipped worker: chatgpt 5h tight',
    });
    // Remove GLM -> DeepSeek (unmetered) beats google-ai-ultra (unknown).
    const withoutGlm = { ...mixedSeats, routing: { ...mixedSeats.routing, simple_fast: ['worker-ultra', 'worker-ds', 'worker'] as const } };
    expect(selectSeatRoute('simple_fast', withoutGlm, codex5hTight).id).toBe('worker-ds');
    // Only google-ai-ultra + blocked chatgpt -> google-ai-ultra selected.
    const ultraOnly = { ...mixedSeats, routing: { ...mixedSeats.routing, simple_fast: ['worker-ultra', 'worker'] as const } };
    expect(selectSeatRoute('simple_fast', ultraOnly, codex5hTight)).toMatchObject({
      id: 'worker-ultra',
      line: 'route simple_fast: worker-ultra (pi google-ai-ultra/gemini-4-neon high; google_ai_ultra unknown); skipped worker: chatgpt 5h tight',
    });

    // Pool fallback ranks known surplus ahead of tight, excludes 5h-tight candidates via workerQuotaEligible,
    // and keeps pool order when quota is unknown so subscription seats do not downgrade to Flash API.
    const pool = [workerAgyClaudePool(), NATIVE_SEATS_PRESET.worker, mixedSeats['worker-light']];
    const knownFallbackQuota = seatAccountQuotas([codexWith5h(10, 4, 25, 18), ...agyNormal], mixedSeats.routing);
    expect(rankWorkerPoolFallback('worker-opus', pool, knownFallbackQuota)[0]).toEqual(NATIVE_SEATS_PRESET.worker);
    expect(workerQuotaEligible('worker-opus', NATIVE_SEATS_PRESET.worker, fiveHourHeadroomTight)).toBe(false);
    const unknownFallbackQuota = seatAccountQuotas([], mixedSeats.routing);
    expect(rankWorkerPoolFallback('worker-opus', [NATIVE_SEATS_PRESET.worker, mixedSeats['worker-light']], unknownFallbackQuota)[0])
      .toEqual(NATIVE_SEATS_PRESET.worker);

    function workerAgyClaudePool(): SeatConfigV1 {
      return { runtime: 'agy', model: 'claude-opus-5-5-high', advisor_model: null, effort: null, tools: ['edit', 'gh', 'net', 'read', 'shell'], fleet: [] };
    }
  });
});

describe('quota classification', () => {
  test('the report decoder preserves a built report and rejects malformed wire shapes', () => {
    const report = buildQuotaReport([
      decodeClaudeQuotaCapture({ observed_at: new Date(NOW).toISOString(), rate_limits: { seven_day: week(50, 84) } }),
      decodeCodexRateLimitsResult({ rateLimits: {
        primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
        planType: 'pro', credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      } }, new Date(NOW).toISOString()),
      decodeCodexRateLimitsResult({}, new Date(NOW).toISOString()),
    ], NOW);
    expect(decodeQuotaReport(report)).toBe(report);
    const nullable = structuredClone(report);
    nullable.accounts[1]!.codex!.credits = null;
    nullable.accounts[1]!.codex!.plan_type = null;
    expect(decodeQuotaReport(nullable)).toBe(nullable);
    const rows: Array<[string, unknown]> = [
      ['protocol', 'other'], ['read_at', null], ['accounts', {}], ['accounts.0', []],
      ['accounts.0.account', 'other'], ['accounts.0.source', 'other'], ['accounts.0.observed_at', 1],
      ['accounts.0.state', 'absent'], ['accounts.0.reason', false], ['accounts.0.windows', {}],
      ['accounts.0.windows.0', null], ['accounts.0.windows.0.window', 1],
      ['accounts.0.windows.0.window_minutes', '300'], ['accounts.0.windows.0.used_percent', NaN],
      ['accounts.0.windows.0.resets_at', 1], ['accounts.0.windows.0.elapsed_percent', false],
      ['accounts.0.windows.0.pace', Infinity], ['accounts.0.windows.0.state', 'other'], ['accounts.0.windows.0.reason', {}],
      ['accounts.1.codex', undefined], ['accounts.1.codex.plan_type', 1], ['accounts.1.codex.credits', []],
      ['accounts.1.codex.credits.has_credits', 'yes'], ['accounts.1.codex.credits.unlimited', 0],
      ['accounts.1.codex.credits.balance', 12], ['accounts.1.codex.rate_limit_reached_type', false],
      ['accounts.1.codex.field_errors', null], ['accounts.1.codex.field_errors', [1]],
    ];
    const at = (value: unknown, path: string[]): Record<string, unknown> => path.reduce((row, key) => (row as Record<string, unknown>)[key], value) as Record<string, unknown>;
    for (const [path, invalid] of rows) {
      const value = structuredClone(report), keys = path.split('.'), key = keys.pop()!;
      at(value, keys)[key] = invalid;
      expect(() => decodeQuotaReport(value), path).toThrow();
    }
    for (const path of ['', 'accounts.0', 'accounts.0.windows.0', 'accounts.1.codex', 'accounts.1.codex.credits']) {
      const keys = path ? path.split('.') : [];
      const fields = Object.keys(at(report, keys));
      for (const key of [...fields, 'extra']) {
        const value = structuredClone(report), row = at(value, keys);
        if (key === 'extra') row.extra = true; else delete row[key];
        expect(() => decodeQuotaReport(value), `${path}.${key}`).toThrow();
      }
    }
    for (const value of [null, [], 'report']) expect(() => decodeQuotaReport(value)).toThrow();
  });

  test('an operator mark is the google_ai_ultra exhaustion source until its reset, and deep routing skips the pool (#4264)', () => {
    const markedAt = new Date(NOW - HOUR).toISOString(), resetsAt = new Date(NOW + 10 * 24 * HOUR).toISOString();
    const mark = decodeGoogleAiUltraExhaustionMark({ marked_at: markedAt, resets_at: resetsAt });
    const account = classifyQuotaReading(googleAiUltraQuotaReading(mark, NOW), NOW);
    expect(account).toMatchObject({ account: 'google_ai_ultra', source: 'operator_mark', observed_at: markedAt, state: 'exhausted' });
    expect(classifyQuotaReading(googleAiUltraQuotaReading(mark, Date.parse(resetsAt)), Date.parse(resetsAt)))
      .toEqual(classifyQuotaReading(unknownQuotaReading('google_ai_ultra', 'no Google AI Ultra quota reader'), NOW));
    expect(googleAiUltraQuotaReading(null, NOW)).toEqual(unknownQuotaReading('google_ai_ultra', 'no Google AI Ultra quota reader'));
    // A mark older than the stale limit still holds: the operator set it once for the whole month.
    const old = decodeGoogleAiUltraExhaustionMark({ marked_at: new Date(NOW - 20 * 24 * HOUR).toISOString(), resets_at: resetsAt });
    expect(classifyQuotaReading(googleAiUltraQuotaReading(old, NOW), NOW).state).toBe('exhausted');

    const report = buildQuotaReport([googleAiUltraQuotaReading(mark, NOW)], NOW);
    expect(decodeQuotaReport(report)).toBe(report);
    const onChatgpt = structuredClone(report);
    onChatgpt.accounts[0]!.account = 'chatgpt';
    expect(() => decodeQuotaReport(onChatgpt)).toThrow();

    // Date.parse rolls a day that does not exist into the next month; the parser refuses it (fixed clock: 2027-02-20).
    expect(Date.parse('2027-02-29T00:00:00+08:00')).toBe(Date.parse('2027-02-28T16:00:00.000Z'));
    expect(parseCalendarInstant('2027-02-29T00:00:00+08:00')).toBeNull();
    for (const text of ['2027-02-30T00:00:00Z', '2027-04-31T00:00Z', '2027-13-01T00:00Z', '2027-02-10T24:00:00Z', '2027-02-10T10:60Z',
      '2027-02-10T10:00:60Z', '2027-02-10T10:00:00+24:00', '2027-02-10T10:00:00+08:60', '2027-02-10T10:00:00', '2027-02-10']) {
      expect(parseCalendarInstant(text), text).toBeNull();
    }
    expect(parseCalendarInstant('2028-02-29T00:00:00+08:00')).toBe(Date.parse('2028-02-28T16:00:00.000Z'));
    expect(parseCalendarInstant('2027-03-01T00:00:00+08:00')).toBe(Date.parse('2027-02-28T16:00:00.000Z'));
    expect(parseCalendarInstant('2027-02-28T20:30-05:30')).toBe(Date.parse('2027-03-01T02:00:00.000Z'));
    expect(parseCalendarInstant('2027-02-20T00:00:00.5Z')).toBe(Date.parse('2027-02-20T00:00:00.500Z'));
    const febNow = Date.parse('2027-02-20T00:00:00.000Z');
    expect(() => decodeGoogleAiUltraExhaustionMark({ marked_at: new Date(febNow).toISOString(), resets_at: '2027-02-29T00:00:00.000Z' }))
      .toThrow('google_ai_ultra_mark_invalid: marked_at and resets_at must be ISO UTC instants');

    for (const invalid of [null, [], { marked_at: markedAt }, { marked_at: markedAt, resets_at: resetsAt, extra: 1 },
      { marked_at: markedAt, resets_at: '2026-11-14T12:00:00+08:00' }, { marked_at: markedAt, resets_at: markedAt },
      { marked_at: markedAt, resets_at: new Date(Date.parse(markedAt) + 31 * 24 * HOUR + 1000).toISOString() }]) {
      expect(() => decodeGoogleAiUltraExhaustionMark(invalid), JSON.stringify(invalid)).toThrow('google_ai_ultra_mark_invalid');
    }
    expect(decodeGoogleAiUltraExhaustionMark({ marked_at: markedAt, resets_at: new Date(Date.parse(markedAt) + 31 * 24 * HOUR).toISOString() }).marked_at).toBe(markedAt);

    const ultra = PI_GEMINI_SEATS['worker-neon-deep'];
    const seats = { ...PI_GEMINI_SEATS, routing: { ...PI_GEMINI_SEATS.routing, simple_deep: ['worker-neon-deep', 'worker'] as const } };
    const exhausted = seatAccountQuotas([account], seats.routing);
    expect(workerQuotaEligible('worker-neon-deep', ultra, exhausted)).toBe(false);
    expect(selectSeatRoute('simple_deep', seats, exhausted)).toMatchObject({ id: 'worker' });
    expect(selectSeatRoute('simple_deep', seats, exhausted).line).toContain('skipped worker-neon-deep: google_ai_ultra exhausted');
    const unmarked = seatAccountQuotas([classifyQuotaReading(googleAiUltraQuotaReading(null, NOW), NOW)], seats.routing);
    expect(selectSeatRoute('simple_deep', seats, unmarked).id).toBe('worker-neon-deep');
  });

  test.each([
    // [case, seven_day used, hours to reset, window state, account state] — elapsed at 84 h is 50%.
    // five_hour is absent, so the account state is the seven_day state.
    ['used at 95 is exhausted', 95, 84, 'exhausted', 'exhausted'],
    ['headroom under 15 is tight', 86, 160, 'tight', 'tight'],
    ['pace over +15 is tight', 66, 84, 'tight', 'tight'],
    ['pace +15 exactly is normal', 65, 84, 'normal', 'normal'],
    ['pace under -25 with the reset under 24 h is surplus', 60, 12, 'surplus', 'surplus'],
    ['pace under -25 with the reset 24 h or more away is normal', 10, 84, 'normal', 'normal'],
  ] as const)('%s', (_name, used, hours, windowState, accountState) => {
    const account = claude({ seven_day: week(used, hours) });
    expect(account.windows.find(window => window.window === 'seven_day')?.state).toBe(windowState);
    expect(account.state).toBe(accountState);
  });

  test.each([
    // [case, window used, hours to reset, exhaustion line, window state, account state] — elapsed at 84 h is 50%.
    // The pace is used - 50, so a 95% window is over +15 and reads tight below a line of 100.
    ['the default line is 95', 95, 84, undefined, 'exhausted', 'exhausted'],
    ['94% used stays below the default line', 94, 84, undefined, 'tight', 'tight'],
    ['a 95% window is tight at a line of 100', 95, 84, 100, 'tight', 'tight'],
    ['a 100% window is exhausted at a line of 100', 100, 84, 100, 'exhausted', 'exhausted'],
    ['a 50% window is exhausted at the lowest line', 50, 84, 50, 'exhausted', 'exhausted'],
  ] as const)('the exhaustion line decides the state: %s', (_name, used, hours, line, windowState, accountState) => {
    const reading = decodeClaudeQuotaCapture({ observed_at: new Date(NOW).toISOString(), rate_limits: { seven_day: week(used, hours) } });
    const account = line === undefined ? classifyQuotaReading(reading, NOW) : classifyQuotaReading(reading, NOW, line);
    expect(account.windows.find(window => window.window === 'seven_day')?.state).toBe(windowState);
    expect(account.state).toBe(accountState);
  });

  test.each([
    ['positive balance covers an exhausted window', 97, '12.50', false, null, 'all', 0, 'normal', 'available credits cover usage'],
    ['positive balance covers a tight window at the floor', 90, '12.50', false, null, 'all', 12.5, 'normal', 'available credits cover usage'],
    ['unlimited credits cover usage at any floor', 97, null, true, 'rate_limit_reached', 'all', 1000, 'normal', 'unlimited credits cover usage'],
    ['a provider limit still stops finite credits', 97, '12.50', false, 'rate_limit_reached', 'all', 0, 'exhausted', 'rate_limit_reached_type rate_limit_reached'],
    ['zero balance does not cover usage', 97, '0', false, null, 'all', 0, 'exhausted', null],
    ['a balance below the floor does not cover usage', 97, '12.50', false, null, 'all', 13, 'exhausted', null],
    ['review mode leaves the account classification intact', 97, '12.50', false, null, 'review', 0, 'exhausted', null],
    ['off mode leaves the account classification intact', 97, '12.50', false, null, 'off', 0, 'exhausted', null],
  ] as const)('ChatGPT credit classification: %s', (_name, usedPercent, balance, unlimited, reached, mode, floor, state, reason) => {
    const reading = decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000 },
      secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: (NOW + 84 * HOUR) / 1000 },
      credits: { hasCredits: balance !== null && Number(balance) > 0, unlimited, balance }, rateLimitReachedType: reached,
    } }, new Date(NOW).toISOString());
    reading.credit_routing = { codex_credit_mode: mode, codex_credit_floor: floor };
    expect(classifyQuotaReading(reading, NOW)).toMatchObject({ state, reason, windows: [
      { window: 'primary', state: usedPercent >= 95 ? 'exhausted' : 'tight', used_percent: usedPercent },
      { window: 'secondary', state: 'normal' },
    ] });
  });

  test('a provider-reported limit is exhausted at any exhaustion line', () => {
    const reading = decodeCodexRateLimitsResult({ rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: (NOW + 84 * HOUR) / 1000 }, rateLimitReachedType: 'rate_limit_reached',
    } }, new Date(NOW).toISOString());
    expect(classifyQuotaReading(reading, NOW, 100)).toMatchObject({ state: 'exhausted', reason: 'rate_limit_reached_type rate_limit_reached' });
  });

  test('the worst window wins and each failed field names its reason', () => {
    const fiveHour = { used_percentage: 96, resets_at: (NOW + HOUR) / 1000 };
    expect(claude({ five_hour: fiveHour, seven_day: week(60, 12) }).state).toBe('exhausted');
    expect(claude({ five_hour: { used_percentage: 10, resets_at: (NOW + 4 * HOUR) / 1000 }, seven_day: week(60, 12) }).state).toBe('normal');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, 'seven_day absent'],
      [{ seven_day: null }, 'seven_day absent'],
      [{ seven_day: 'x' }, 'seven_day is not an object'],
      [{ seven_day: { resets_at: week(1, 1).resets_at } }, 'seven_day.used_percentage missing or not 0-100'],
      [{ seven_day: { used_percentage: 101, resets_at: week(1, 1).resets_at } }, 'seven_day.used_percentage missing or not 0-100'],
      [{ seven_day: { used_percentage: 5, resets_at: '1762300000' } }, 'seven_day.resets_at missing or not Unix seconds'],
      [{ seven_day: week(5, -1) }, 'window reset after the reading'],
      [{ seven_day: week(5, 200) }, 'resets_at is beyond the window length'],
    ];
    for (const [windows, reason] of cases) {
      const account = claude(windows);
      expect(account.state).toBe('unknown');
      expect(account.windows.find(window => window.window === 'seven_day')).toMatchObject({ state: 'unknown', reason, elapsed_percent: null, pace: null });
    }
  });

  test('a reading-level failure makes every window unknown', () => {
    const cases: Array<[unknown, string]> = [
      [{ observed_at: new Date(NOW - 31 * 60_000).toISOString(), rate_limits: { seven_day: week(1, 84) } }, 'reading older than 30 min'],
      [{ observed_at: '2026-11-04 12:00', rate_limits: {} }, 'observed_at is not ISO-8601 UTC'],
      [{ observed_at: new Date(NOW).toISOString(), rate_limits: {}, extra: 1 }, 'capture is not { observed_at, rate_limits }'],
      [{ observed_at: new Date(NOW).toISOString(), rate_limits: [] }, 'rate_limits is not an object'],
    ];
    for (const [capture, reason] of cases) {
      const account = classifyQuotaReading(decodeClaudeQuotaCapture(capture), NOW);
      expect(account).toMatchObject({ account: 'claude', state: 'unknown', reason });
      expect(account.windows.every(window => window.state === 'unknown' && window.reason === reason)).toBe(true);
    }
  });

  test('the Codex decoder reads rateLimits only and fails closed per field', () => {
    const window = (used: number, minutes: number | null, hours: number) => ({ usedPercent: used, windowDurationMins: minutes, resetsAt: (NOW + hours * HOUR) / 1000 });
    const result = {
      rateLimits: { primary: window(10, 300, 4), secondary: window(1, 10_080, 167), credits: { hasCredits: true, unlimited: false, balance: '34410.83' }, planType: 'pro', rateLimitReachedType: null },
      rateLimitsByLimitId: { codex: { primary: window(99, 300, 4) } },
    };
    const normal = classifyQuotaReading(decodeCodexRateLimitsResult(result, new Date(NOW).toISOString()), NOW);
    expect(normal).toMatchObject({ account: 'chatgpt', state: 'normal', reason: null, codex: { plan_type: 'pro', credits: { has_credits: true, unlimited: false, balance: '34410.83' }, field_errors: [] } });
    expect(normal.windows.map(w => [w.window, w.state, w.elapsed_percent])).toEqual([['primary', 'normal', 20], ['secondary', 'normal', 0.6]]);
    const reached = decodeCodexRateLimitsResult({ rateLimits: { ...result.rateLimits, rateLimitReachedType: 'rate_limit_reached' } }, new Date(NOW).toISOString());
    expect(classifyQuotaReading(reached, NOW)).toMatchObject({ state: 'exhausted', reason: 'rate_limit_reached_type rate_limit_reached' });
    const broken = decodeCodexRateLimitsResult({ rateLimits: { primary: window(10, null, 4), secondary: null, credits: { hasCredits: 'yes' }, planType: 7 } }, new Date(NOW).toISOString());
    expect(classifyQuotaReading(broken, NOW)).toMatchObject({
      state: 'unknown',
      reason: 'no window of 10080 min',
      windows: [{ window: 'primary', state: 'unknown', reason: 'primary.windowDurationMins missing or not a positive integer' }, { window: 'secondary', state: 'absent', reason: 'secondary absent' }],
      codex: { plan_type: null, credits: null, field_errors: ['planType is not a string or null', 'credits is not { hasCredits, unlimited, balance }'] },
    });
    expect(classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: { rateLimitReachedType: 3 } }, new Date(NOW).toISOString()), NOW)).toMatchObject({ state: 'unknown', reason: 'rateLimitReachedType is not a string or null' });
    expect(buildQuotaReport([decodeCodexRateLimitsResult({}, new Date(NOW).toISOString())], NOW).accounts[0]).toMatchObject({ state: 'unknown', reason: 'result.rateLimits is not an object' });
  });

  test('staleness preserves only valid exhausted windows until their respective resets', () => {
    const observed_at = new Date(NOW - 31 * 60_000).toISOString();
    const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
    const reading = (used: number, reset: number) => decodeClaudeQuotaCapture({ observed_at, rate_limits: {
      five_hour: week(used, reset), seven_day: week(100, 48),
    } });
    const account = classifyQuotaReading(reading(100, 2), NOW);
    expect(accountExhaustedResetAt(account, NOW)).toBe(at(2));
    expect(accountExhaustedResetAt(classifyQuotaReading(reading(100, 2), Date.parse(at(2))), Date.parse(at(2)))).toBe(at(48));
    expect(classifyQuotaReading(reading(100, 2), Date.parse(at(48))).state).toBe('unknown');
    for (const sample of [reading(94, 2), reading(100, 6)]) {
      expect(classifyQuotaReading({ ...sample, windows: sample.windows.slice(0, 1) }, NOW)).toMatchObject({
        state: 'unknown', reason: 'reading older than 30 min',
        windows: [{ state: 'unknown', elapsed_percent: null, pace: null }],
      });
    }
    const codex = classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits: {
      rateLimitReachedType: 'rate_limit_reached',
      primary: { windowDurationMins: 300, usedPercent: 10, resetsAt: (NOW + HOUR) / 1000 },
      secondary: { windowDurationMins: 10080, usedPercent: 10, resetsAt: (NOW + 24 * HOUR) / 1000 },
    } }, at(0)), NOW);
    expect(accountExhaustedResetAt(codex, NOW)).toBe(at(1));
    expect(accountExhaustedResetAt(codex, Date.parse(at(24)))).toBeNull();
  });

  test('the weekly window decides the account and an absent non-weekly window is absent', () => {
    const stale = new Date(NOW - 31 * 60_000).toISOString();
    const codexWindow = (used: number, minutes: number, hours: number) => ({ usedPercent: used, windowDurationMins: minutes, resetsAt: (NOW + hours * HOUR) / 1000 });
    const codex = (rateLimits: Record<string, unknown>, observedAt = new Date(NOW).toISOString()) => classifyQuotaReading(decodeCodexRateLimitsResult({ rateLimits }, observedAt), NOW);
    const fiveHour = (used: number) => ({ used_percentage: used, resets_at: (NOW + 4 * HOUR) / 1000 });
    const weekly = codexWindow(5, 10_080, 160), short = codexWindow(10, 300, 4);
    const rows: Array<[string, ReturnType<typeof classifyQuotaReading>, string, string | null, Array<[string, string, string | null]>]> = [
      // [case, account report, account state, account reason, [window, state, reason]]
      ['claude weekly absent', claude({ five_hour: fiveHour(10) }), 'unknown', null, [['five_hour', 'normal', null], ['seven_day', 'unknown', 'seven_day absent']]],
      ['claude weekly absent, five_hour exhausted', claude({ five_hour: fiveHour(96) }), 'exhausted', null, [['five_hour', 'exhausted', null], ['seven_day', 'unknown', 'seven_day absent']]],
      ['claude weekly absent, five_hour tight', claude({ five_hour: fiveHour(90) }), 'tight', null, [['five_hour', 'tight', null], ['seven_day', 'unknown', 'seven_day absent']]],
      ['claude weekly malformed, five_hour exhausted', claude({ five_hour: fiveHour(96), seven_day: { used_percentage: 5 } }), 'exhausted', null, [['five_hour', 'exhausted', null], ['seven_day', 'unknown', 'seven_day.resets_at missing or not Unix seconds']]],
      ['claude weekly stale', claude({ seven_day: week(10, 84) }, stale), 'unknown', 'reading older than 30 min', [['five_hour', 'unknown', 'reading older than 30 min'], ['seven_day', 'unknown', 'reading older than 30 min']]],
      ['claude weekly malformed', claude({ five_hour: fiveHour(10), seven_day: { used_percentage: 5 } }), 'unknown', null, [['five_hour', 'normal', null], ['seven_day', 'unknown', 'seven_day.resets_at missing or not Unix seconds']]],
      ['claude non-weekly undefined', claude({ seven_day: week(10, 84) }), 'normal', null, [['five_hour', 'absent', 'five_hour absent'], ['seven_day', 'normal', null]]],
      ['claude non-weekly null', claude({ five_hour: null, seven_day: week(10, 84) }), 'normal', null, [['five_hour', 'absent', 'five_hour absent'], ['seven_day', 'normal', null]]],
      ['claude non-weekly malformed', claude({ five_hour: 'x', seven_day: week(10, 84) }), 'unknown', null, [['five_hour', 'unknown', 'five_hour is not an object'], ['seven_day', 'normal', null]]],
      ['claude non-weekly valid', claude({ five_hour: fiveHour(96), seven_day: week(10, 84) }), 'exhausted', null, [['five_hour', 'exhausted', null], ['seven_day', 'normal', null]]],
      ['codex weekly absent', codex({ primary: short, secondary: null }), 'unknown', 'no window of 10080 min', [['primary', 'normal', null], ['secondary', 'absent', 'secondary absent']]],
      ['codex weekly absent, primary exhausted', codex({ primary: codexWindow(96, 300, 4), secondary: null }), 'exhausted', 'no window of 10080 min', [['primary', 'exhausted', null], ['secondary', 'absent', 'secondary absent']]],
      ['codex weekly absent, primary tight', codex({ primary: codexWindow(90, 300, 4), secondary: null }), 'tight', 'no window of 10080 min', [['primary', 'tight', null], ['secondary', 'absent', 'secondary absent']]],
      ['codex weekly malformed, primary exhausted', codex({ primary: codexWindow(96, 300, 4), secondary: { ...weekly, usedPercent: -1 } }), 'exhausted', null, [['primary', 'exhausted', null], ['secondary', 'unknown', 'secondary.usedPercent missing or not a non-negative integer']]],
      ['codex weekly stale', codex({ primary: weekly, secondary: null }, stale), 'unknown', 'reading older than 30 min', [['primary', 'unknown', 'reading older than 30 min'], ['secondary', 'unknown', 'reading older than 30 min']]],
      ['codex weekly malformed', codex({ primary: { ...weekly, usedPercent: -1 }, secondary: null }), 'unknown', null, [['primary', 'unknown', 'primary.usedPercent missing or not a non-negative integer'], ['secondary', 'absent', 'secondary absent']]],
      ['codex non-weekly undefined', codex({ primary: weekly }), 'normal', null, [['primary', 'normal', null], ['secondary', 'absent', 'secondary absent']]],
      ['codex non-weekly null', codex({ primary: weekly, secondary: null }), 'normal', null, [['primary', 'normal', null], ['secondary', 'absent', 'secondary absent']]],
      ['codex non-weekly malformed', codex({ primary: weekly, secondary: { ...short, resetsAt: 0 } }), 'unknown', null, [['primary', 'normal', null], ['secondary', 'unknown', 'secondary.resetsAt missing or not Unix seconds']]],
      ['codex non-weekly valid', codex({ primary: codexWindow(90, 300, 4), secondary: weekly }), 'tight', null, [['primary', 'tight', null], ['secondary', 'normal', null]]],
    ];
    for (const [name, account, state, reason, windows] of rows) {
      expect([name, account.state, account.reason, account.windows.map(window => [window.window, window.state, window.reason])]).toEqual([name, state, reason, windows]);
    }
    const line = formatQuotaReport(buildQuotaReport([decodeCodexRateLimitsResult({ rateLimits: { primary: weekly, secondary: null } }, new Date(NOW).toISOString())], NOW));
    expect(line).toStartWith('chatgpt: normal | primary normal 5% used, pace +0.2, ');
    expect(line).toContain('; secondary absent | read ');
    expect(line).toEndWith(`read ${new Date(NOW).toISOString()} (0s ago)`);

    // Freshness age, stale marker, and window-level unknown reasons are visible in formatted quota output.
    const freshAge = formatQuotaReport(buildQuotaReport([
      decodeCodexRateLimitsResult({ rateLimits: { primary: weekly, secondary: null } }, new Date(NOW - 12 * 60_000).toISOString()),
    ], NOW));
    expect(freshAge).toContain(`read ${new Date(NOW - 12 * 60_000).toISOString()} (12m ago)`);
    const staleLine = formatQuotaReport(buildQuotaReport([
      decodeClaudeQuotaCapture({ observed_at: new Date(NOW - 90 * 60_000).toISOString(), rate_limits: { seven_day: week(10, 84) } }),
    ], NOW));
    expect(staleLine).toContain('claude: unknown | reading older than 30 min |');
    expect(staleLine).toContain('(1h 30m ago, stale)');
    const agyMissingWeekly = decodeAgyUsage(
      `Gemini Models\tFive Hour Limit Remaining\t90%\t${new Date(NOW + 2 * HOUR).toISOString()}`,
      new Date(NOW - 5 * 60_000).toISOString(),
    )!;
    const agyUnknownLine = formatQuotaReport(buildQuotaReport([agyMissingWeekly.agy_gemini], NOW));
    expect(agyUnknownLine).toStartWith('agy_gemini: unknown | agy /usage did not report a weekly limit |');
    expect(agyUnknownLine).toEndWith(`read ${new Date(NOW - 5 * 60_000).toISOString()} (5m ago)`);
  });
});

const FAKE_CODEX = `#!${process.execPath}
const fs = require('node:fs');
const mode = process.env.FAKE_CODEX_MODE;
const args = process.argv.slice(2).join(' ');
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === '--version') { console.log('codex-cli 99.0.0'); process.exit(0); }
if (args === 'login status') {
  if (mode === 'error' || mode === 'exit') process.exit(1);
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
const out = message => process.stdout.write(JSON.stringify(message) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (process.env.FAKE_CODEX_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv: process.argv.slice(2), message: JSON.parse(line) }) + '\\n');
  }
  const message = JSON.parse(line);
  if (mode === 'exit') process.exit(3);
  if (message.method === 'initialize') {
    out({ method: 'account/updated', params: {} });
    out({ id: message.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake' } });
  } else if (message.method === 'model/list') {
    if (mode === 'error') return out({ id: message.id, error: { code: -32603, message: 'not logged in' } });
    out({ id: message.id, result: { data: [{ model: 'gpt-6.2-sol' }], nextCursor: null } });
  } else if (message.method === 'config/read') {
    out({ id: message.id, result: { config: { model: 'gpt-6.2-sol' } } });
  } else if (message.method === 'account/rateLimits/read') {
    if (mode === 'error') return out({ id: message.id, error: { code: -32603, message: 'not logged in' } });
    const primaryUsed = mode === 'primary-exhausted' ? 97 : 50;
    const resetsAt = Math.floor(Date.now() / 1000) + 167 * 3600;
    out({ id: message.id, result: { rateLimits: { primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 2 * 3600 }, secondary: { usedPercent: mode === 'exhausted' ? 95 : mode === '90-left' ? 10 : 1, windowDurationMins: 10080, resetsAt }, credits: { hasCredits: true, unlimited: false, balance: '34410.83' }, planType: 'pro', rateLimitReachedType: null } } });
  }
});
`;

const fakeAgyTrap = (log: string) => `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
require('node:fs').appendFileSync(${JSON.stringify(log)}, args + '\\n');
process.stderr.write('unexpected agy invocation: ' + args + '\\n');
process.exit(99);
`;

function writeFixtureCommand(bin: string, name: string, script: string): void {
  const body = script.replace(/^#!.*\r?\n/u, '');
  if (process.platform === 'win32') {
    writeFileSync(join(bin, `${name}.cjs`), body);
    writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    return;
  }
  writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
}

function writePiFixture(bin: string, script: string): void {
  const body = script.replace(/^#!.*\r?\n/u, '');
  if (process.platform === 'win32') {
    const pkgDir = join(bin, 'node_modules', '@earendil-works', 'pi-coding-agent');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.5.0', bin: { pi: 'pi.cjs' } }));
    writeFileSync(join(pkgDir, 'pi.cjs'), body);
    writeFileSync(join(bin, 'pi.cmd'), `@"${process.execPath}" "%~dp0node_modules\\@earendil-works\\pi-coding-agent\\pi.cjs" %*\r\n`);
    return;
  }
  writeFileSync(join(bin, 'pi'), `#!${process.execPath}\n${body}`, { mode: 0o755 });
}

function fixture(codexMode: string | null, withAgyTrap = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quota-')));
  fixtures.push(root);
  const home = join(root, 'home'), bin = join(root, 'bin'), log = join(root, 'codex.jsonl');
  mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
  mkdirSync(bin);
  if (codexMode !== null) writeFixtureCommand(bin, 'codex', FAKE_CODEX);
  const agyLog = join(root, 'agy.jsonl');
  if (withAgyTrap) writeFixtureCommand(bin, 'agy', fakeAgyTrap(agyLog));
  const nodePath = process.platform === 'win32' ? Bun.which('node') : null;
  const pathEntries = nodePath ? [bin, dirname(nodePath)] : [bin];
  const env = {
    HOME: home, PATH: pathEntries.join(delimiter), TMPDIR: tmpdir(), BUN_INSTALL: join(home, '.bun'),
    FAKE_CODEX_LOG: log, FAKE_CODEX_MODE: codexMode ?? '',
    ...(process.platform === 'win32' ? {
      PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
      ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    } : {}),
  };
  return { home, bin, env, log, agyLog };
}

function fixtureMagpie(env: Record<string, string>, output: string, exitCode = 0, entry = 'magpie'): string {
  const bin = env.PATH.split(delimiter)[0]!;
  const log = join(env.HOME, 'magpie.json');
  const body = `require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
console.log(${JSON.stringify(output)});
process.exit(${exitCode});
`;
  if (entry === 'magpie') writeFixtureCommand(bin, 'magpie', body);
  else writeFileSync(join(bin, entry), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return log;
}

function magpieSubscription(nowMs: number, used = 97) {
  return {
    provider: 'codex', kind: 'subscription', name: 'private-magpie-name', user: 'private-magpie-user@example.invalid',
    readAt: new Date(nowMs).toISOString().replace('Z', '+00:00'),
    balance: '12.50 credits',
    windows: [
      { name: '7 days', used, remaining: 100 - used, resetsAt: new Date(nowMs + 84 * HOUR).toISOString().replace('Z', '+00:00') },
      { name: 'Image generation', used: 0, remaining: 100, text: true, display: 'Unknown', lane: 'images' },
    ],
  };
}

function quota(args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, 'quota', ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 40_000 });
}

function seatsArgv(args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, 'seats', 'argv', ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 40_000 });
}

function configureAgySeats(home: string): void {
  const base = NATIVE_SEATS_PRESET;
  const worker = base['worker-neon'];
  const workerDeep = { ...worker, model: 'claude-opus-5-5-high' };
  const advisor = { ...base.advisor, model: 'gemini-4-carbon-high' };
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
    agents: { enabled: ['antigravity', 'claude', 'codex', 'pi'], uses: { docs: [], review: [] }, default_docs: null },
    seats: { ...base, worker, advisor,
      'worker-deep': workerDeep, routing: { ...base.routing, simple_fast: ['worker', 'worker-deep'] },
    },
  }));
}

const FAKE_SEAT_CATALOG = `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const id = basename(process.argv[1]).replace(/\.cjs$/u, '');
const record = (call) => appendFileSync(process.env.SEAT_POOL_LOG, JSON.stringify({ id, call, cwd: process.cwd() }) + '\\n');
const args = process.argv.slice(2).join(' ');
record(args);
const mode = id === 'claude' ? process.env.SEAT_POOL_CLAUDE : process.env.SEAT_POOL_CODEX;
if (args === '--version') { console.log(id === 'claude' ? '99.0.0 (Claude Code)' : 'codex-cli 99.0.0'); process.exit(0); }
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === 'auth status --json') {
  console.log(JSON.stringify({ loggedIn: mode !== 'signed_out', email: 'private-catalog-fixture@example.invalid' }));
  process.exit(mode === 'signed_out' ? 1 : 0);
}
if (args === 'login status') {
  console.error(mode === 'signed_out' ? 'Not logged in' : 'Logged in using ChatGPT');
  process.exit(mode === 'signed_out' ? 1 : 0);
}
if (!args.startsWith('-p --input-format stream-json') && args !== 'app-server --listen stdio://') process.exit(9);
if (mode === 'catalog_error') { console.error('private-catalog-fixture'); process.exit(3); }
const out = (payload) => console.log(JSON.stringify(payload));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const method = id === 'claude' ? message.request.subtype : message.method;
  record(method);
  switch (method) {
    case 'list_models': out({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response: { models: [
      { value: 'opus' }, { value: 'sonnet', disabled: true, description: 'private-catalog-fixture' }, { value: 'private-free-id' },
    ] } } }); break;
    case 'initialize': out({ id: message.id, result: {} }); break;
    case 'initialized': break;
    case 'model/list': out({ id: message.id, result: { data: [
      { model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-astra', hidden: true },
      ...(mode === 'terra_listed' ? [{ model: 'gpt-6.1-terra' }] : []),
    ], nextCursor: null } }); break;
    case 'config/read': out({ id: message.id, result: { config: { model: 'private-free-id' } } }); break;
    default: process.exit(9);
  }
});
`;

function poolFixture(...runtimes: string[]) {
  const f = fixture(null);
  const env = { ...f.env, BUN_INSTALL: mkdtempSync(join(f.home, 'bun-install-')), SEAT_POOL_LOG: join(f.home, 'pool-calls.jsonl') };
  for (const id of runtimes) writeFixtureCommand(f.bin, id, FAKE_SEAT_CATALOG);
  const cache = join(f.home, '.repo-harness', 'seats', 'pool.json');
  const run = (args: string[] = ['--json'], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [CLI, 'seats', 'pool', ...args], { cwd: ROOT, env: { ...env, ...extra }, encoding: 'utf8', timeout: 40_000 });
  return { ...f, env, cache, run };
}

describe('rh seats pool', () => {
  const ultraSandboxSupported = process.platform === 'darwin' || process.platform === 'linux';
  const ultraExcludedExpectation = (
    sandboxSupported: boolean,
    fallbackStatus: 'signed_out' | 'unknown',
    fallbackHint?: string,
  ) => (
    sandboxSupported
      ? { status: fallbackStatus, ...(fallbackHint === undefined ? {} : { hint: fallbackHint }) }
      : { status: 'pi_ultra_sandbox_required', reason: SEAT_POOL_REASONS.pi_ultra_sandbox_required, hint: null }
  );
  const expectedWorkerExcludedWhenPiMissing = (sandboxSupported: boolean) => {
    const ultraStatus = sandboxSupported ? 'not_installed' : 'pi_ultra_sandbox_required';
    return [
      ['claude-opus-5-5-high', 'not_installed'],
      ['gemini-4-neon-low', 'not_installed'], ['gemini-4-neon-medium', 'not_installed'],
      ['gemini-4-neon-high', 'not_installed'], ['gemini-4-neon-xhigh', 'not_installed'],
      ['google-ai-ultra/gemini-4-neon', ultraStatus],
      ['magpie/codex/gpt-6.2-sol', 'not_installed'],
      ['zai/glm-5.3-flash', 'not_installed'], ['magpie/group/deepseek-v4.1-flash', 'not_installed'],
      ...['low', 'medium', 'high', 'xhigh'].map(effort => [`gemini-4-hydrogen-${effort}`, 'not_installed']),
      ['google-ai-ultra/gemini-4-hydrogen', ultraStatus],
      ['gpt-6.2-astra', 'not_listed'],
    ];
  };

  test('Pi verifies Magpie and Z.ai auth and excludes missing, signed-out, blocked, and unknown providers', () => {
    const f = poolFixture();
    const writeZaiPi = (zaiMode: 'ready' | 'not_ready') => writePiFixture(f.bin, `
const args = process.argv.slice(2).join(' ');
if (args === 'list') { console.log('No packages installed.'); process.exit(0); }
if (args === 'auth check --provider zai --json --no-refresh') {
  const ready = ${JSON.stringify(zaiMode)} === 'ready';
  console.log(JSON.stringify(ready ? { status: 'ready', provider: 'zai', authType: 'api_key' } : { status: 'not_ready', provider: 'zai', reason: 'credentials_not_configured' }));
  process.exit(ready ? 0 : 1);
}
if (args === 'auth check --provider google-ai-ultra --json --no-refresh') {
  console.log(JSON.stringify({ status: 'not_ready', provider: 'google-ai-ultra' }));
  process.exit(1);
}
process.exit(1);
`);
    writeZaiPi('ready');
    const extensions = join(f.home, '.pi', 'agent', 'extensions');
    mkdirSync(extensions, { recursive: true });
    writeFileSync(join(extensions, 'magpie.ts'), '');
    const seats = { ...PI_GEMINI_SEATS, worker: { ...PI_GEMINI_SEATS.worker, fleet: [] },
      'worker-neon-deep': { ...PI_GEMINI_SEATS['worker-neon-deep'], fleet: [] },
      routing: { ...PI_GEMINI_SEATS.routing, unavailable_pi_providers: ['magpie/group'] } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const pool = decodeSeatPool(JSON.parse(result.stdout));
    expect(pool.runtimes.find(entry => entry.id === 'pi')).toEqual({ id: 'pi', installation: 'available', sign_in: 'not_checked', models: 'not_checked' });
    const workerRow = pool.seats.find(row => row.seat === 'worker');
    expect(workerRow?.pool).toMatchObject([
      { model: 'magpie/codex/gpt-6.2-sol', account: 'chatgpt', status: 'available' },
      { model: 'zai/glm-5.3-flash', status: 'available' },
    ]);
    expect(workerRow?.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({
        model: 'google-ai-ultra/gemini-4-neon',
        ...ultraExcludedExpectation(
          ultraSandboxSupported,
          'signed_out',
          'Run pi auth login google-ai-ultra (or /login google-ai-ultra in pi); sign-in expires every 7 days and is per machine.',
        ),
      }),
      expect.objectContaining({
        model: 'google-ai-ultra/gemini-4-hydrogen',
        ...ultraExcludedExpectation(ultraSandboxSupported, 'signed_out'),
      }),
      expect.objectContaining({ model: 'magpie/group/deepseek-v4.1-flash', status: 'provider_unavailable' }),
    ]));
    expect(workerRow?.excluded.filter(entry => entry.status === 'pi_ultra_sandbox_required').map(entry => entry.model)).toEqual(
      ultraSandboxSupported ? [] : ['google-ai-ultra/gemini-4-neon', 'google-ai-ultra/gemini-4-hydrogen'],
    );
    expect(pool.seats.find(row => row.seat === 'advisor')?.pool).toEqual([]);
    expect(pool.seats.find(row => row.seat === 'worker-neon-deep')?.configured).toMatchObject({
      in_pool: false,
      reason: ultraSandboxSupported ? 'signed_out' : 'pi_ultra_sandbox_required',
    });
    expect(pool.seats.find(row => row.seat === 'worker-light')?.pool).toContainEqual(expect.objectContaining({ model: 'magpie/zcode/GLM-5.4' }));
    expect(result.stdout).not.toContain('signed in');
    expect(JSON.parse(readFileSync(f.cache, 'utf8'))).toEqual(JSON.parse(result.stdout));

    writeZaiPi('not_ready');
    const signedOut = f.run();
    expect(signedOut.status, signedOut.stderr).toBe(0);
    const signedOutRow = decodeSeatPool(JSON.parse(signedOut.stdout)).seats.find(entry => entry.seat === 'worker');
    expect(signedOutRow?.excluded).toContainEqual(expect.objectContaining({ model: 'zai/glm-5.3-flash', status: 'signed_out', hint: 'Set ZAI_API_KEY for Pi.' }));

    writePiFixture(f.bin, 'process.exit(2);\n');
    const unknown = f.run();
    expect(unknown.status, unknown.stderr).toBe(0);
    const row = decodeSeatPool(JSON.parse(unknown.stdout)).seats.find(entry => entry.seat === 'worker');
    expect(row?.excluded).toContainEqual(expect.objectContaining({
      model: 'google-ai-ultra/gemini-4-neon',
      ...ultraExcludedExpectation(ultraSandboxSupported, 'unknown'),
    }));
    expect(row?.excluded).toContainEqual(expect.objectContaining({ model: 'zai/glm-5.3-flash', status: 'unknown' }));
  });

  test.each([
    ['present', 'available'], ['missing', 'not_installed'], ['signed_out', 'signed_out'], ['unsupported', 'unknown'],
    ['timeout', 'unknown'], ['malformed', 'unknown'], ['empty', 'unknown'],
  ] as const)('agy projects one native catalog observation into the advisor pool (%s)', (branch, expected) => {
      const f = poolFixture();
      const free = 'private-free-id';
      const model = 'gemini-4-neon-high';
      const advisor = { runtime: 'agy', model: free, effort: null, advisor_model: null, fleet: [], tools: ['net', 'read', 'shell'] } as const;
      writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG, advisor } }));
      const catalogs: Record<typeof branch, AgyCatalogFixture> = {
        present: [{ id: 'gemini-4-neon', efforts: ['high'] }, free], missing: [], signed_out: 'signed_out',
        unsupported: [], timeout: 'timeout', malformed: 'malformed', empty: [],
      };
      if (branch !== 'missing') writeFixtureCommand(f.bin, 'agy', agyCatalogScript(catalogs[branch], branch === 'unsupported' ? '1.4.9' : undefined));
      const fresh = f.run();
      expect(fresh.status, fresh.stderr).toBe(0);
      const report = decodeSeatPool(JSON.parse(fresh.stdout));
      const row = report.seats.find(item => item.seat === 'advisor')!;
      const high = [...row.pool, ...row.excluded].find(entry => entry.model === model)!;
      expect(high.status).toBe(expected);
      if (branch === 'present') {
        expect(high.account).toBe('agy_gemini');
        expect(effectiveSeatConfig('advisor', { ...DEFAULT_SEATS_CONFIG, advisor }, seatAccountQuotas([], DEFAULT_SEATS_CONFIG.routing))).toEqual(advisor);
        expect(row.excluded.find(entry => entry.model === 'gemini-4-neon-low')?.status).toBe('not_listed');
      }
      const cache = readFileSync(f.cache, 'utf8');
      for (const output of [fresh.stdout, fresh.stderr, cache]) {
        expect(output).not.toContain(free);
        expect(output).not.toContain('private-catalog-text');
      }
      expect(row.configured).toMatchObject({ table_entry: false, in_pool: false, field: 'seats.advisor.model' });
    }, 30_000,
  );

  test('Claude and Codex use only OAR installation, sign-in and catalogs and keep table order', () => {
    const f = poolFixture('claude', 'codex');
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'codex' as const, model: 'private-free-id' } };
    const config = JSON.stringify({ seats });
    const configPath = join(f.home, '.repo-harness', 'config.json');
    writeFileSync(configPath, config);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const report = decodeSeatPool(JSON.parse(result.stdout));
    const row = report.seats.find(entry => entry.seat === 'worker')!;
    expect(row.pool.map(entry => [entry.runtime, entry.model, entry.account])).toEqual([
      ['claude', 'opus', 'claude'], ['codex', 'gpt-6.2-sol', 'chatgpt'],
    ]);
    expect(row.excluded.map(entry => [entry.model, entry.status])).toEqual(expectedWorkerExcludedWhenPiMissing(ultraSandboxSupported));
    expect(row.configured).toEqual({ field: 'seats.worker.model', table_entry: false, in_pool: false, reason: 'outside_recommendations' });
    const calls = readFileSync(f.env.SEAT_POOL_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.map(({ id, call }) => `${id} ${call.startsWith('-p ') ? '-p' : call}`)).toEqual([
      'claude --version', 'claude auth status --json', 'claude -p', 'claude list_models',
      'codex app-server --help', 'codex --version', 'codex login status', 'codex app-server --listen stdio://',
      'codex initialize', 'codex initialized', 'codex model/list', 'codex config/read',
    ]);
    expect(new Set(calls.map(({ cwd }) => cwd)).size).toBe(1);
    expect(calls[0].cwd).toContain(`${sep}rh-seat-pool-`);
    const human = f.run([]);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toContain('seats.worker.model');
    for (const output of [result.stdout, result.stderr, human.stdout, human.stderr, readFileSync(f.cache, 'utf8')]) {
      expect(output).not.toContain('private-free-id');
      expect(output).not.toContain('private-catalog-fixture');
    }
    expect(readFileSync(configPath, 'utf8')).toBe(config);
  });

  test.each([
    ['darwin', true],
    ['linux', true],
    ['win32', false],
  ] as const)('buildSeatPool enforces the Google AI Ultra sandbox rule per platform on %s', (platform, sandboxSupported) => {
    const seats = {
      ...PI_GEMINI_SEATS,
      worker: { ...PI_GEMINI_SEATS.worker, fleet: [] as const },
      'worker-neon-deep': { ...PI_GEMINI_SEATS['worker-neon-deep'], fleet: [] as const },
      routing: { ...PI_GEMINI_SEATS.routing, unavailable_pi_providers: ['magpie/group'] },
    };
    const collectedAt = '2026-12-12T00:00:00.000Z';
    const unavailableRuntimes: SeatPoolProbe[] = [
      emptySeatPoolProbe('claude', 'not_installed'),
      emptySeatPoolProbe('codex', 'not_installed'),
      emptySeatPoolProbe('agy', 'not_installed'),
    ];
    const piAvailablePool = decodeSeatPool(buildSeatPool(seats, [
      ...unavailableRuntimes,
      {
        ...emptySeatPoolProbe('pi', 'available'),
        platform,
        piProviders: { magpie: 'available', zai: 'available', 'google-ai-ultra': 'signed_out' },
      },
    ], collectedAt));
    const workerWhenPiAvailable = piAvailablePool.seats.find(entry => entry.seat === 'worker')!;
    expect(workerWhenPiAvailable.pool.map(entry => entry.model)).toEqual(['magpie/codex/gpt-6.2-sol', 'zai/glm-5.3-flash']);
    expect(workerWhenPiAvailable.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({
        model: 'google-ai-ultra/gemini-4-neon',
        ...ultraExcludedExpectation(
          sandboxSupported,
          'signed_out',
          'Run pi auth login google-ai-ultra (or /login google-ai-ultra in pi); sign-in expires every 7 days and is per machine.',
        ),
      }),
      expect.objectContaining({
        model: 'google-ai-ultra/gemini-4-hydrogen',
        ...ultraExcludedExpectation(sandboxSupported, 'signed_out'),
      }),
      expect.objectContaining({ model: 'magpie/group/deepseek-v4.1-flash', status: 'provider_unavailable' }),
    ]));
    expect(piAvailablePool.seats.find(entry => entry.seat === 'worker-neon-deep')?.configured).toMatchObject({
      in_pool: false,
      reason: sandboxSupported ? 'signed_out' : 'pi_ultra_sandbox_required',
    });

    const piUnknownPool = decodeSeatPool(buildSeatPool(seats, [
      ...unavailableRuntimes,
      {
        ...emptySeatPoolProbe('pi', 'available'),
        platform,
        piProviders: { magpie: 'available', zai: 'unknown', 'google-ai-ultra': 'unknown' },
      },
    ], collectedAt));
    const workerWhenPiUnknown = piUnknownPool.seats.find(entry => entry.seat === 'worker')!;
    expect(workerWhenPiUnknown.excluded).toContainEqual(expect.objectContaining({
      model: 'google-ai-ultra/gemini-4-neon',
      ...ultraExcludedExpectation(sandboxSupported, 'unknown'),
    }));
    expect(workerWhenPiUnknown.excluded).toContainEqual(expect.objectContaining({ model: 'zai/glm-5.3-flash', status: 'unknown' }));

    const piMissingPool = decodeSeatPool(buildSeatPool(
      { ...DEFAULT_SEATS_CONFIG, worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'codex', model: 'private-free-id' } },
      [
        { id: 'claude', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
        { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] },
        emptySeatPoolProbe('agy', 'not_installed'),
        { ...emptySeatPoolProbe('pi', 'not_installed'), platform },
      ],
      collectedAt,
    ));
    const workerWhenPiMissing = piMissingPool.seats.find(entry => entry.seat === 'worker')!;
    expect(workerWhenPiMissing.configured).toEqual({
      field: 'seats.worker.model', table_entry: false, in_pool: false, reason: 'outside_recommendations',
    });
    expect(workerWhenPiMissing.excluded.map(entry => [entry.model, entry.status])).toEqual(expectedWorkerExcludedWhenPiMissing(sandboxSupported));
    for (const poolReport of [piAvailablePool, piUnknownPool, piMissingPool]) {
      for (const seatRow of poolReport.seats) {
        for (const entry of [...seatRow.pool, ...seatRow.excluded]) {
          const isUltra = entry.runtime === 'pi' && entry.model.startsWith('google-ai-ultra/');
          if (isUltra && !sandboxSupported) {
            expect(entry.status).toBe('pi_ultra_sandbox_required');
          } else {
            expect(entry.status).not.toBe('pi_ultra_sandbox_required');
          }
        }
      }
    }
  });

  test('a new probe replaces a stale signed-out result and maps a failed catalog to unknown', () => {
    const f = poolFixture('claude', 'codex');
    const negative = f.run(['--json'], { SEAT_POOL_CLAUDE: 'signed_out', SEAT_POOL_CODEX: 'signed_out' });
    expect(negative.status, negative.stderr).toBe(0);
    const old = decodeSeatPool(JSON.parse(negative.stdout));
    const oldRow = old.seats.find(row => row.seat === 'orchestrator')!;
    expect(oldRow.pool).toEqual([]);
    expect(oldRow.excluded[0]).toMatchObject({ model: 'opus', status: 'signed_out', hint: 'Run claude auth login.' });
    expect(readFileSync(f.env.SEAT_POOL_LOG, 'utf8')).not.toMatch(/list_models|model\/list/u);
    writeFileSync(f.cache, JSON.stringify({ ...old, collected_at: '2026-11-01T00:00:00.000Z' }));
    const fresh = f.run(['--json'], { SEAT_POOL_CODEX: 'catalog_error' });
    expect(fresh.status, fresh.stderr).toBe(0);
    const current = decodeSeatPool(JSON.parse(fresh.stdout));
    expect(current.seats.find(row => row.seat === 'orchestrator')?.configured).toMatchObject({ table_entry: true, in_pool: true, reason: 'available' });
    expect(current.seats.find(row => row.seat === 'worker')?.excluded).toContainEqual(expect.objectContaining({ model: 'gpt-6.2-sol', status: 'unknown' }));
    expect(current.collected_at).not.toBe('2026-11-01T00:00:00.000Z');
    expect(JSON.parse(readFileSync(f.cache, 'utf8'))).toEqual(JSON.parse(fresh.stdout));
    expect(fresh.stderr).not.toContain('private-catalog-fixture');
  });

  test('a cache path with an unrelated file leaves the file intact and still reports the fresh pool', () => {
    const f = poolFixture();
    mkdirSync(join(f.home, '.repo-harness', 'seats'));
    const ownerFile = JSON.stringify({ text: 'unrelated fixture' });
    writeFileSync(f.cache, ownerFile);
    const fresh = f.run();
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stderr).toContain('seat_pool_cache_write_failed');
    expect(decodeSeatPool(JSON.parse(fresh.stdout)).seats.every(row => row.pool.length === 0)).toBe(true);
    expect(readFileSync(f.cache, 'utf8')).toBe(ownerFile);
  });
});

function launchSeat(seat: string, env: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, 'seats', 'launch', seat, '--cwd', ROOT, '--task', 'Test launch', '--json'],
    { cwd: ROOT, env: { ...env, REPO_HARNESS_GIT_BIN: Bun.which('git')! }, encoding: 'utf8', timeout: 40_000 });
}

function seedPiHookFixture(bunInstall: string): void {
  const extensionDir = join(bunInstall, 'install', 'global', 'node_modules', 'repo-harness', 'src', 'pi');
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(join(extensionDir, 'extension.ts'), '');
}

function fixtureHerdr(env: Record<string, string>, log: string): void {
  writeFileSync(join(env.PATH!.split(delimiter)[0]!, 'herdr-app'), `#!${process.execPath}
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ spaces: [{ id: 'sp1', name: 'sp1', folder: ${JSON.stringify(ROOT)}, active: true, tabs: [] }] }));
  process.exit(0);
}
require('node:fs').writeFileSync(${JSON.stringify(log)}, process.argv[4]);
console.log(JSON.stringify({ tab: 'tb1', terminal: 't9' }));
`, { mode: 0o755 });
}

describe('rh seats launch availability', () => {
  test('catalog auth loss blocks the runtime before the quota-selected model check', () => {
    expect(seatRuntimeBlock('worker', 'codex', [{
      id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'unauthenticated', listed: [],
    }])).toContain('Runtime signed out.');
  });
  test('a missing default runtime reports a redacted pool hint and starts no tab', () => {
    const f = poolFixture();
    writePiFixture(f.bin, `
const args = process.argv.slice(2).join(' ');
if (args === 'list') { console.log('No packages installed.'); process.exit(0); }
if (args === 'auth check --provider zai --json --no-refresh') {
  console.log(JSON.stringify({ status: 'ready', provider: 'zai', authType: 'api_key' }));
  process.exit(0);
}
process.exit(1);
`);
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'codex' as const, model: 'gpt-6.1-terra' } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const refused = launchSeat('worker', f.env);
    expect([refused.status, refused.stdout, JSON.parse(refused.stderr)]).toEqual([1, '', {
      ok: false, error: 'seat_provider_unavailable',
      message: expect.stringMatching(/The worker seat cannot launch\. codex: Runtime not found on PATH\. See seats\.worker\.model\..*Available pool for worker: pi zai\/glm-5\.3-flash\.$/u),
    }]);
    expect(existsSync(tab)).toBe(false);
    expect(existsSync(f.env.SEAT_POOL_LOG)).toBe(false);
  });

  // Launches that expect a POSIX herdr-app tab creation stay POSIX-only.
  test.skipIf(process.platform === 'win32')('a recommended codex worker checks the native runtime catalog before launch', () => {
    const f = poolFixture('codex');
    const model = 'gpt-6.2-astra';
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...NATIVE_SEATS_PRESET.worker, model } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const refused = launchSeat('worker', f.env);
    expect([refused.status, refused.stdout]).toEqual([1, '']);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: 'seat_provider_unavailable',
      message: expect.stringContaining('codex: Model missing from the runtime catalog. See seats.worker.model.') });
    expect(existsSync(tab)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('a saved retired Terra worker still checks the native runtime catalog', () => {
    const f = poolFixture('codex');
    const model = 'gpt-6.1-terra';
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...NATIVE_SEATS_PRESET.worker, model } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const refused = launchSeat('worker', f.env);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: 'seat_provider_unavailable' });
    expect(existsSync(tab)).toBe(false);
    const started = launchSeat('worker', { ...f.env, SEAT_POOL_CODEX: 'terra_listed' });
    expect(started.status, started.stderr).toBe(0);
    expect(JSON.parse(readFileSync(tab, 'utf8')).argv).toContain(model);
  });

  test('a signed-out runtime refuses a stored free id before quota or tab start', () => {
    const f = poolFixture('codex');
    const free = 'private-free-id';
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'codex' as const, model: free } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const refused = launchSeat('worker', { ...f.env, SEAT_POOL_CODEX: 'signed_out' });
    expect([refused.status, refused.stdout]).toEqual([1, '']);
    expect(JSON.parse(refused.stderr)).toEqual({ ok: false, error: 'seat_provider_unavailable',
      message: expect.stringMatching(/codex: Runtime signed out\. See seats\.worker\.model\. Run codex login\. Available pool for worker: empty\./u) });
    expect(refused.stderr).not.toContain(free);
    expect(existsSync(tab)).toBe(false);
    const calls = readFileSync(f.env.SEAT_POOL_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line).call);
    expect(calls).toEqual(['app-server --help', '--version', 'login status']);
  });

  test.skipIf(process.platform === 'win32')('launch checks the quota-selected advisor model when the configured model is absent from the catalog', () => {
    const f = poolFixture('claude');
    const seats = { ...DEFAULT_SEATS_CONFIG, advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'claude' as const, model: 'fable', effort: 'high' } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const catalog = f.run();
    expect(catalog.status, catalog.stderr).toBe(0);
    expect(decodeSeatPool(JSON.parse(catalog.stdout)).seats.find(row => row.seat === 'advisor')?.configured)
      .toMatchObject({ in_pool: false, reason: 'not_listed' });
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const result = launchSeat('advisor', f.env);
    expect(result.status, result.stderr).toBe(0);
    const argv = JSON.parse(readFileSync(tab, 'utf8')).argv as string[];
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
  });

  test.skipIf(process.platform === 'win32')('launch ignores a stale negative and sends the unchanged free id only to the tab', () => {
    const f = poolFixture('claude');
    const free = 'private-free-id';
    const seats = { ...DEFAULT_SEATS_CONFIG, orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, model: free } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const negative = f.run(['--json'], { SEAT_POOL_CLAUDE: 'signed_out' });
    expect(negative.status, negative.stderr).toBe(0);
    const stale = JSON.stringify({ ...decodeSeatPool(JSON.parse(negative.stdout)), collected_at: '2026-11-01T00:00:00.000Z' });
    writeFileSync(f.cache, stale);
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);
    const result = launchSeat('orchestrator', f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, model: 'seats.orchestrator.model', placement: { tab: 'tb1' } });
    expect(result.stdout + result.stderr).not.toContain(free);
    expect(JSON.parse(readFileSync(tab, 'utf8')).argv).toContain(free);
    expect(readFileSync(f.cache, 'utf8')).toBe(stale);
  });

  test.skipIf(process.platform === 'win32').each(['default', 'override'])('a Magpie launch checks the %s agent path without executing Pi', (source) => {
    const f = poolFixture('pi');
    seedPiHookFixture(f.env.BUN_INSTALL);
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-light': { ...PI_GEMINI_SEATS['worker-light'], model: 'magpie/group/deepseek-v4.1-flash' } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const agentDirectory = source === 'override' ? join(f.home, 'pi-override') : join(f.home, '.pi', 'agent');
    const env = source === 'override' ? { ...f.env, PI_CODING_AGENT_DIR: agentDirectory } : f.env;
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(env, tab);
    const refused = launchSeat('worker-light', env);
    expect([refused.status, refused.stdout]).toEqual([1, '']);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: 'seat_provider_unavailable',
      message: expect.stringMatching(/Magpie extension missing.*extensions\/magpie\.ts.*PI_CODING_AGENT_DIR.*seats\.routing\.unavailable_pi_providers.*seats\.worker-light\.model/u) });
    expect(existsSync(tab)).toBe(false);

    const shell = join(f.home, 'shell');
    writeFileSync(shell, "#!/bin/sh\nprintf '%s\\n' 'RESULT[a smile :)' 'then a span `echo INJECTED-BY-BACKTICK`]'\n", { mode: 0o755 });
    mkdirSync(join(agentDirectory, 'extensions'), { recursive: true });
    writeFileSync(join(agentDirectory, 'extensions', 'magpie.ts'), 'throw new Error("metadata only");');
    writeFileSync(join(agentDirectory, 'settings.json'), JSON.stringify({ shellPath: shell }));
    const result = launchSeat('worker-light', env);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(tab, 'utf8')).argv).toContain('magpie');
    expect(existsSync(f.env.SEAT_POOL_LOG)).toBe(false);
  });

  test('planned worker and reviewer launches honor the Claude saving reservation', async () => {
    const f = poolFixture();
    const worker = DEFAULT_SEATS_CONFIG['worker-opus'];
    const reviewer = { ...DEFAULT_SEATS_CONFIG.reviewer, advisor_model: 'fable' };
    const seats = { ...DEFAULT_SEATS_CONFIG, reviewer };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const now = Date.now();
    const capture = { observed_at: new Date(now).toISOString(), rate_limits: {
      seven_day: { used_percentage: 81, resets_at: Math.floor(now / 1000) + 3600 },
    } };
    writeFileSync(join(f.home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify(capture));
    const quota = seatAccountQuotas([classifyQuotaReading(decodeClaudeQuotaCapture(capture), now)], seats.routing);
    const probes: SeatPoolProbe[] = [{ id: 'claude', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] }];

    const dispatch = seatLaunch('worker-opus', {}, f.env, ROOT, undefined, {
      probes, quota, route: { id: 'worker-opus', seat: worker, line: 'route: worker-opus' },
    });
    const review = seatLaunch('reviewer', { pr: '42' }, f.env, ROOT,
      { id: 'reviewer', seat: reviewer, line: 'reviewer: reviewer' }, { probes });
    const outcomes = await Promise.allSettled([dispatch, review]);
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: { code: 'seat_quota_reserved' } },
      { status: 'rejected', reason: { code: 'seat_quota_reserved' } },
    ]);
  });

  test.skipIf(process.platform === 'win32')('rh seats launch probes pool and reads quota on its own while seatLaunch with preflight reuses supplied probes and quota (#3896)', async () => {
    const f = poolFixture();
    const codexScript = `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const record = (call) => appendFileSync(process.env.SEAT_POOL_LOG, JSON.stringify({ id: 'codex', call }) + '\\n');
const args = process.argv.slice(2).join(' ');
record(args);
if (args === '--version') { console.log('codex-cli 99.0.0'); process.exit(0); }
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (args !== 'app-server --listen stdio://' && args !== 'app-server') process.exit(9);
const out = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  record(message.method);
  switch (message.method) {
    case 'initialize': out({ id: message.id, result: {} }); break;
    case 'initialized': break;
    case 'model/list': out({ id: message.id, result: { data: [{ model: 'gpt-6.2-sol' }], nextCursor: null } }); break;
    case 'config/read': out({ id: message.id, result: { config: { model: 'gpt-6.2-sol' } } }); break;
    case 'account/rateLimits/read':
      out({ id: message.id, result: { rateLimits: {
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 2 * 3600 },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 84 * 3600 },
        credits: { hasCredits: false, unlimited: false, balance: null },
        planType: 'pro',
        rateLimitReachedType: null,
      } } });
      break;
    default: process.exit(9);
  }
});
`;
    writeFileSync(join(f.bin, 'codex'), codexScript, { mode: 0o755 });
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...NATIVE_SEATS_PRESET.worker, runtime: 'codex' as const, model: 'gpt-6.2-sol' } };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const tab = join(f.home, 'tab.json');
    fixtureHerdr(f.env, tab);

    // Standalone `rh seats launch worker` still runs both the pool probe and the quota read.
    const standalone = launchSeat('worker', f.env);
    expect(standalone.status, standalone.stderr).toBe(0);
    const standaloneCalls = readFileSync(f.env.SEAT_POOL_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { id: string; call: string });
    expect(standaloneCalls.filter(entry => entry.call === 'model/list')).toHaveLength(1);
    expect(standaloneCalls.filter(entry => entry.call === 'account/rateLimits/read')).toHaveLength(1);

    // Reusing supplied preflight skips both pool probing and quota reads while still enforcing probe and quota blocks.
    rmSync(f.env.SEAT_POOL_LOG, { force: true });
    const availableProbe: SeatPoolProbe = { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] };
    const signedOutProbe: SeatPoolProbe = { id: 'codex', installation: 'available', sign_in: 'logged_out', models: 'not_checked', listed: [] };
    const normalQuota: SeatAccountQuotas = {
      claude: { state: 'normal', remaining: 80, mode: 'normal' },
      chatgpt: { state: 'normal', remaining: 80, mode: 'normal', credits: 'off' },
      agy_gemini: { state: 'unknown', remaining: null },
      agy_other: { state: 'unknown', remaining: null },
      google_ai_ultra: { state: 'unknown', remaining: null },
      gemini_app: { state: 'unknown', remaining: null },
    };
    const exhaustedQuota: SeatAccountQuotas = {
      ...normalQuota,
      chatgpt: { state: 'exhausted', remaining: 0, mode: 'normal', credits: 'off' },
    };

    const reused = await seatLaunch('worker', {}, f.env, ROOT, undefined, { probes: [availableProbe], quota: normalQuota });
    expect(reused.runtime).toBe('codex');
    await expect(seatLaunch('worker', {}, f.env, ROOT, undefined, { probes: [signedOutProbe], quota: normalQuota }))
      .rejects.toThrow(SeatProviderUnavailableError);
    await expect(seatLaunch('worker', {}, f.env, ROOT, undefined, { probes: [availableProbe], quota: exhaustedQuota }))
      .rejects.toThrow(/chatgpt account is exhausted/);
    expect(existsSync(f.env.SEAT_POOL_LOG)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('rh seats launch Pi early exit check (#3759)', () => {
  function setupLabeledPiFixture(options: {
    readonly hcScript: string;
    readonly placement?: Record<string, unknown>;
    readonly config?: Record<string, unknown>;
    readonly runtimes?: readonly string[];
  }) {
    const f = poolFixture(...(options.runtimes ?? ['pi']));
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'quota-pi-repo-')));
    fixtures.push(repo);
    initGitRepo(repo);
    writeFileSync(join(repo, 'README.md'), 'init\n');
    commitAll(repo, 'init');
    const at = '2026-12-01T00:00:00.000Z';
    writeFileSync(join(f.home, '.repo-harness', 'registered-repos.json'), JSON.stringify({
      version: 1, authorizationRevision: 0,
      repos: [{ id: repoHarnessRepoIdFor(repo), path: repo, accessMode: 'read_only', source: 'manual', registeredAt: at, lastSeenAt: at, panePrefix: 'rh' }],
    }));
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify(options.config ?? { seats: defaultSeatsConfig('magpie') }));
    seedPiHookFixture(f.env.BUN_INSTALL);
    mkdirSync(join(f.home, '.pi', 'agent', 'extensions'), { recursive: true });
    writeFileSync(join(f.home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
    const shell = join(f.home, 'shell');
    writeFileSync(shell, "#!/bin/sh\nprintf '%s\\n' 'RESULT[a smile :)' 'then a span `echo INJECTED-BY-BACKTICK`]'\n", { mode: 0o755 });
    writeFileSync(join(f.home, '.pi', 'agent', 'settings.json'), JSON.stringify({ shellPath: shell }));
    const herdrLog = join(f.home, 'herdr.jsonl');
    const placement = options.placement ?? { tab: 'tb1', terminal: 't9' };
    writeFileSync(join(f.bin, 'herdr-app'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(herdrLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ spaces: [{ id: 'sp1', name: 'sp1', folder: ${JSON.stringify(repo)}, active: true, tabs: [] }] }));
  process.exit(0);
}
console.log(JSON.stringify(${JSON.stringify(placement)}));
`, { mode: 0o755 });
    const hcLog = join(f.home, 'hc.jsonl');
    writeFileSync(join(f.bin, 'hc'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(hcLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ terminals: [] }));
  process.exit(0);
}
${options.hcScript}
`, { mode: 0o755 });
    const env = { ...f.env, REPO_HARNESS_HOME: join(f.home, '.repo-harness'), PATH: [f.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
    const readLog = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : [];
    const runLaunch = (args: string[]) => spawnSync(process.execPath, [CLI, 'seats', 'launch', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 40_000 });
    return { ...f, repo, env, hcLog, herdrLog, readLog, runLaunch };
  }

  test.each(['shell', 'finished'] as const)('labeled Pi seats launch fails closed with seat_startup_failed on %s, keeps pane open, writes no launch event and leaks no secret model', (mode) => {
    const secretModel = 'custom-provider/sk-placeholder-secret-9999';
    const f = setupLabeledPiFixture({
      config: {
        seats: DEFAULT_SEATS_CONFIG,
        seat_overrides: {
          gatekeeper: { runtime: 'pi', model: secretModel, effort: 'high', authorized_at: '2026-12-01T00:00:00.000Z', instruction: 'Test secret override' },
        },
      },
      hcScript: `console.log(JSON.stringify(${JSON.stringify({
        address: 't9', name: null, state: mode === 'finished' ? 'finished' : 'live', turn: 0, status: null, pid: 100, reason: mode === 'finished' ? 'exited' : null,
        labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '12' },
        foreground: mode === 'finished' ? null : { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/tmp' },
      })}));`,
    });
    const result = f.runLaunch(['gatekeeper', '--repository-id', '1', '--pr', '12', '--cwd', f.repo, '--task', 'Private task text', '--json']);
    expect([result.status, result.stdout]).toEqual([1, '']);
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({ ok: false, error: 'seat_startup_failed' });
    expect(body.message).toContain('gatekeeper');
    expect(body.message).toContain('t9');
    expect(body.message).toContain('seats.gatekeeper.model');
    expect(body.message).toContain('hc read t9');
    expect(body.message).toContain('close the pane');
    expect(body.message).toContain('release the claim or marker if there is one');
    for (const leaked of [secretModel, 'custom-provider', 'sk-placeholder-secret', 'Private task text']) {
      expect(result.stderr).not.toContain(leaked);
    }
    expect(existsSync(lifecycleIndexPath(1, f.env))).toBe(false);
    expect(existsSync(f.env.SEAT_POOL_LOG)).toBe(false);
    const hcSubcommands = f.readLog(f.hcLog).map(call => call[0]);
    expect(hcSubcommands.filter(sub => sub === 'get')).toEqual(['get']);
    expect(hcSubcommands.some(sub => ['kill', 'rm', 'send', 'read'].includes(sub!))).toBe(false);
    expect(f.readLog(f.herdrLog).some(call => call[1] === 'pane.close')).toBe(false);
  });

  test('labeled Pi seats launch succeeds immediately on status.app=pi, and skips checks for unlabeled launches, non-Pi runtimes and existing-terminal reset', async () => {
    const f = setupLabeledPiFixture({
      runtimes: ['pi', 'claude'],
      hcScript: `console.log(JSON.stringify(${JSON.stringify({
        address: 't9', name: null, state: 'live', turn: 0, status: { state: 'idle', app: 'pi' }, pid: 100, reason: null,
        labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '12' },
        foreground: { pid: 101, name: 'pi', argv: ['pi'], cwd: '/tmp' },
      })}));`,
    });
    const piCalls = () => existsSync(f.env.SEAT_POOL_LOG)
      ? readFileSync(f.env.SEAT_POOL_LOG, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string; call: string; cwd: string }).filter(entry => entry.id === 'pi')
      : [];
    const started = f.runLaunch(['gatekeeper', '--repository-id', '1', '--pr', '12', '--cwd', f.repo, '--task', 'Review PR', '--json']);
    expect(started.status, started.stderr).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({ ok: true, placement: { tab: 'tb1', terminal: 't9' } });
    const startedHc = f.readLog(f.hcLog).map(call => call[0]);
    expect(startedHc.filter(sub => sub === 'get')).toEqual(['get']);
    expect(startedHc.some(sub => ['kill', 'rm', 'send', 'read'].includes(sub!))).toBe(false);
    expect(existsSync(lifecycleIndexPath(1, f.env))).toBe(true);
    expect(piCalls()).toEqual([]);

    // Unlabeled Pi launch: no hc get check.
    writeFileSync(f.hcLog, '');
    const unlabeled = f.runLaunch(['worker', '--cwd', f.repo, '--task', 'No labels', '--json']);
    expect(unlabeled.status, unlabeled.stderr).toBe(0);
    expect(f.readLog(f.hcLog)).toEqual([]);
    expect(piCalls()).toEqual([{ id: 'pi', call: 'list', cwd: f.repo }]);

    // Non-Pi labeled launch (reviewer defaults to claude): no hc get check (only reviewPreferredWorkers hc ls).
    writeFileSync(f.hcLog, '');
    const claudeLaunch = f.runLaunch(['reviewer', '--repository-id', '1', '--pr', '12', '--cwd', f.repo, '--task', 'Claude review', '--json']);
    expect(claudeLaunch.status, claudeLaunch.stderr).toBe(0);
    expect(f.readLog(f.hcLog).filter(call => call[0] === 'get')).toEqual([]);

    // Reset in an existing terminal: no hc check and zero Pi calls.
    writeFileSync(f.hcLog, '');
    writeFileSync(f.env.SEAT_POOL_LOG, '');
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({
      seats: { ...DEFAULT_SEATS_CONFIG, advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: 'high' } },
    }));
    const resetLaunch = await seatResetLaunch({ seat: 'advisor', repository: '1' }, f.env, f.repo, false);
    expect(resetLaunch.runtime).toBe('pi');
    expect(f.readLog(f.hcLog)).toEqual([]);
    expect(piCalls()).toEqual([]);
  });

  test('waitForPiSeatStartup and seatTabLaunch handle unowned retries, first shell, -lic, wrong labels, hc errors, remote/missing addresses and 10 s limit with zero real wait', async () => {
    const expected = { repository: '1', seat: 'gatekeeper', pr: '12' };
    const matchingLabels = { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '12' };
    const mkTerm = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
      address: 't9', name: null, state: 'live', turn: 0, status: null, pid: 100, reason: null,
      labels: matchingLabels, foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/tmp' },
      ...overrides,
    });
    const runCheck = async (
      reads: readonly ((timeoutMs: number | undefined) => HcTerminal)[],
      placement: Record<string, unknown> | undefined | null = { tab: 'tb1', terminal: 't9' },
      timeoutMs = PI_SEAT_STARTUP_TIMEOUT_MS,
    ) => {
      let clock = 0;
      let calls = 0;
      const waits: number[] = [];
      const readTimeouts: Array<{ readonly timeoutMs: number | undefined; readonly left: number }> = [];
      const result = await waitForPiSeatStartup({ placement: placement === null ? undefined : placement, expected }, {
        timeoutMs,
        now: () => clock,
        wait: async ms => { waits.push(ms); clock += ms; },
        readTerminal: (_address, opts) => {
          const left = timeoutMs - clock;
          readTimeouts.push({ timeoutMs: opts.timeoutMs, left });
          expect(Number.isSafeInteger(opts.timeoutMs)).toBe(true);
          expect(opts.timeoutMs!).toBeGreaterThanOrEqual(1);
          expect(opts.timeoutMs!).toBeLessThanOrEqual(HERDR_CORE_TIMEOUT_MS);
          expect(opts.timeoutMs!).toBeLessThanOrEqual(left);
          const fn = reads[Math.min(calls, reads.length - 1)]!;
          calls += 1;
          return fn(opts.timeoutMs);
        },
      });
      return { result, calls, waits, elapsed: clock, readTimeouts };
    };

    // Waiting-shell rule edge cases.
    expect(isWaitingShellForeground({ name: 'zsh', argv: ['/bin/zsh', '-li'] })).toBe(true);
    expect(isWaitingShellForeground({ name: '-sh', argv: ['-sh', '--login', '--interactive'] })).toBe(true);
    expect(isWaitingShellForeground({ name: 'zsh', argv: ['/bin/zsh', '-lic', 'pi'] })).toBe(false);
    expect(isWaitingShellForeground({ name: 'pi', argv: ['pi'] })).toBe(false);
    expect(isWaitingShellForeground(null)).toBe(false);

    // status.app=pi ends at once with zero wait.
    const immediate = await runCheck([() => mkTerm({ status: { state: 'idle', app: 'pi' } })]);
    expect({ result: immediate.result, calls: immediate.calls, waits: immediate.waits, elapsed: immediate.elapsed })
      .toEqual({ result: { status: 'started', terminal: 't9' }, calls: 1, waits: [], elapsed: 0 });
    expect(immediate.readTimeouts).toEqual([{ timeoutMs: PI_SEAT_STARTUP_TIMEOUT_MS, left: PI_SEAT_STARTUP_TIMEOUT_MS }]);

    // First shell of tab.new with no seat label (unowned, then non-seat repo-harness label with zsh -li), then status.app=pi -> started.
    const firstShell = await runCheck([
      () => { throw new HerdrCoreError('hc', 'unowned'); },
      () => mkTerm({ labels: { [RH_LABEL.role]: 'task-session' } }),
      () => mkTerm({ status: { state: 'working', app: 'pi' } }),
    ]);
    expect(firstShell.result).toEqual({ status: 'started', terminal: 't9' });
    expect(firstShell.calls).toBe(3);

    // unowned first, then matching labels + null status + zsh -li -> exited.
    const unownedThenExited = await runCheck([
      () => { throw new HerdrCoreError('hc', 'unowned'); },
      () => mkTerm(),
    ]);
    expect(unownedThenExited.result).toEqual({ status: 'exited', terminal: 't9' });
    expect(unownedThenExited.calls).toBe(2);

    // Finished terminal even with stale status.app=pi -> exited.
    const finishedStale = await runCheck([() => mkTerm({ state: 'finished', status: { state: 'error', app: 'pi' }, foreground: null })]);
    expect(finishedStale.result).toEqual({ status: 'exited', terminal: 't9' });

    // unowned until limit, zsh -lic <cmd>, wrong labels -> unknown at exact 10 s limit.
    for (const reader of [
      () => { throw new HerdrCoreError('hc', 'unowned'); },
      () => mkTerm({ foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-lic', '"$@"; exec "$0" -li', '/bin/zsh', 'pi'], cwd: '/tmp' } }),
      () => mkTerm({ labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '99' } }),
      () => mkTerm({ labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'worker', [RH_LABEL.pr]: '12' } }),
    ]) {
      const timedOut = await runCheck([reader]);
      expect(timedOut.result).toEqual({ status: 'unknown', terminal: 't9' });
      expect(timedOut.elapsed).toBe(PI_SEAT_STARTUP_TIMEOUT_MS);
    }

    // Non-unowned hc error -> unknown at once with zero wait.
    const hcFailed = await runCheck([() => { throw new HerdrCoreError('hc', 'failed', 1); }]);
    expect({ result: hcFailed.result, calls: hcFailed.calls, waits: hcFailed.waits, elapsed: hcFailed.elapsed })
      .toEqual({ result: { status: 'unknown', terminal: 't9' }, calls: 1, waits: [], elapsed: 0 });

    // Every read timeout stays bounded by remaining time and HERDR_CORE_TIMEOUT_MS (including short remainder and >10 s budget).
    const bounded = await runCheck([() => { throw new HerdrCoreError('hc', 'unowned'); }], { tab: 'tb1', terminal: 't9' }, 250);
    expect(bounded.result).toEqual({ status: 'unknown', terminal: 't9' });
    expect(bounded.readTimeouts.map(entry => entry.timeoutMs)).toEqual([250, 150, 50]);
    const capped = await runCheck([() => mkTerm({ status: { state: 'idle', app: 'pi' } })], { tab: 'tb1', terminal: 't9' }, HERDR_CORE_TIMEOUT_MS + 5_000);
    expect(capped.readTimeouts[0]!.timeoutMs).toBe(HERDR_CORE_TIMEOUT_MS);

    // Missing or remote address -> unknown at once with zero reads and zero wait.
    for (const badPlacement of [null, { tab: 'tb1' }, { tab: 'tb1', terminal: 'remote/t9' }]) {
      const skipped = await runCheck([() => mkTerm()], badPlacement);
      expect({ result: skipped.result, calls: skipped.calls, waits: skipped.waits, elapsed: skipped.elapsed })
        .toEqual({ result: { status: 'unknown', terminal: null }, calls: 0, waits: [], elapsed: 0 });
    }

    // seatTabLaunch with injected clock/wait: unowned until limit continues as on main; unowned then zsh -li throws seat_startup_failed.
    const f = setupLabeledPiFixture({ hcScript: 'process.exit(99);' });
    const providerUnavailable = (message: string) => new SeatProviderUnavailableError(message);
    let clock = 0;
    const continued = await seatTabLaunch('gatekeeper', { repositoryId: '1', pr: '12' }, { cwd: f.repo, task: 'Private task', focus: false }, providerUnavailable, f.env, {
      now: () => clock,
      wait: async ms => { clock += ms; },
      readTerminal: () => { throw new HerdrCoreError('hc', 'unowned'); },
    });
    expect(continued.placement).toEqual({ tab: 'tb1', terminal: 't9' });
    expect(clock).toBe(PI_SEAT_STARTUP_TIMEOUT_MS);

    let step = 0;
    clock = 0;
    await expect(seatTabLaunch('gatekeeper', { repositoryId: '1', pr: '12' }, { cwd: f.repo, task: 'Private task', focus: false }, providerUnavailable, f.env, {
      now: () => clock,
      wait: async ms => { clock += ms; },
      readTerminal: () => {
        step += 1;
        if (step === 1) throw new HerdrCoreError('hc', 'unowned');
        return mkTerm();
      },
    })).rejects.toMatchObject({ code: 'seat_startup_failed', message: expect.stringContaining('seats.gatekeeper.model') });
    expect(existsSync(f.env.SEAT_POOL_LOG)).toBe(false);
    expect(f.readLog(f.hcLog).every(call => call[0] === 'ls')).toBe(true);
  });
});

describe('rh quota', () => {
  test.each(['codex', 'magpie'] as const)('reads quota through a Windows %s.cmd shim', async provider => {
    const f = fixture(null);
    const entry = `${provider}.cjs`;
    const log = provider === 'codex' ? f.log : fixtureMagpie(f.env, JSON.stringify([magpieSubscription(Date.now())]), 0, entry);
    if (provider === 'codex') writeFileSync(join(f.bin, entry), FAKE_CODEX);
    writeFileSync(join(f.bin, `${provider}.cmd`), `@"${process.execPath}" "%~dp0${entry}" %*\r\n`);
    const reading = await readCodexQuota({ ...f.env, PATHEXT: '.cmd' }, '0.0.0-test', 5_000, DEFAULT_SEATS_CONFIG.routing, 'win32');
    expect(reading).toMatchObject({
      account: 'chatgpt', reason: null,
      source: provider === 'codex' ? 'codex_app_server' : 'magpie_quota',
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (provider === 'codex') {
      expect(calls.map(call => [call.argv, call.message.method])).toEqual([
        [['app-server'], 'initialize'], [['app-server'], 'initialized'], [['app-server'], 'account/rateLimits/read'],
      ]);
    } else {
      expect(calls).toEqual([['quota', 'codex', '--json']]);
    }
  });
  test('a stale exhausted Claude capture still routes past worker-opus', () => {
    const f = fixture('90-left', true);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
    const now = Date.now();
    writeFileSync(join(f.home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({
      observed_at: new Date(now - 31 * 60_000).toISOString(),
      rate_limits: {
        five_hour: { used_percentage: 100, resets_at: Math.floor((now + 2 * HOUR) / 1000) },
        seven_day: { used_percentage: 40, resets_at: Math.floor((now + 84 * HOUR) / 1000) },
      },
    }), { mode: 0o600 });
    const result = quota([], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('claude: exhausted | five_hour exhausted 100% used');
    expect(result.stdout).toContain('seven_day unknown (reading older than 30 min)');
    expect(result.stdout).toContain('skipped worker-opus: claude exhausted');
    expect(result.stdout).toContain('route frontend: none (claude exhausted');
  });

  test('DEFAULT_SEATS_CONFIG emits only agy_gemini and skips the probe with Hosts unset', () => {
    const f = fixture(null, true);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    const report = decodeQuotaReport(JSON.parse(result.stdout));
    expect(report.accounts.slice(2)).toEqual([
      { account: 'agy_gemini', source: 'agy_usage', state: 'unknown', reason: AGY_QUOTA_DISABLED_REASON, observed_at: null, windows: [] },
    ]);
    expect(existsSync(f.agyLog)).toBe(false);
  });

  test('a signed-out agy reports unknown without starting /usage', () => {
    const f = fixture(null, true);
    configureAgySeats(f.home);
    writeFixtureCommand(f.bin, 'agy', `require('node:fs').appendFileSync(${JSON.stringify(f.agyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
${agyCatalogScript('signed_out', '1.5.21')}`);
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(f.agyLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)[0]);
    expect(calls.filter(command => command !== '--help' && command !== '--version')).toEqual(['acp']);
    const report = decodeQuotaReport(JSON.parse(result.stdout));
    expect(report.accounts.slice(2)).toMatchObject([
      { account: 'agy_gemini', state: 'unknown', reason: 'agy is signed out' },
      { account: 'agy_other', state: 'unknown', reason: 'agy is signed out' },
    ]);
    expect(result.stdout + result.stderr).not.toContain('private-catalog-text');
  });

  test('agy exit 2 leaves both configured pools unknown and does not print stderr', () => {
    const f = fixture(null, true);
    configureAgySeats(f.home);
    writeFixtureCommand(f.bin, 'agy', agyCatalogScript(['gemini-4-neon'], '1.5.21', `
      const { appendFileSync, fstatSync, readdirSync } = require('node:fs');
      appendFileSync(${JSON.stringify(f.agyLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: readdirSync('.'),
        stdinIgnored: process.platform === 'win32' || fstatSync(0).isCharacterDevice() }) + '\\n');
      console.error('private-agy-stderr');
      process.exit(2);
    `));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('private-agy-stderr');
    const report = decodeQuotaReport(JSON.parse(result.stdout));
    expect(report.accounts.slice(2)).toEqual((['agy_gemini', 'agy_other'] as const).map(account => ({
      account, source: 'agy_usage', state: 'unknown', reason: 'agy API-key login has no account quota', observed_at: null, windows: [],
    })));
    const text = quota([], f.env);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout.split('\n').filter(line => /^agy_\w+:/.test(line))).toEqual([
      'agy_gemini: unknown | agy API-key login has no account quota',
      'agy_other: unknown | agy API-key login has no account quota',
    ]);
    expect(text.stdout).not.toContain('agy_gemini weekly:');
    expect(text.stdout).not.toContain('agy_other weekly:');
    expect(text.stdout).toContain('route simple_fast: worker (agy gemini-4-neon-high; agy_gemini unknown)');
    // rh quota passes no running-worker counts, so its route lines show none.
    expect(text.stdout.split('\n').filter(line => line.startsWith('route ') && line.includes('running'))).toEqual([]);
    expect(text.stdout).toContain('route simple_deep: worker-neon-deep (agy gemini-4-neon-xhigh; agy_gemini unknown)');
    expect(text.stdout).toContain('advisor: advisor (agy gemini-4-carbon-high; agy_gemini unknown)');
    const calls = readFileSync(f.agyLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toEqual([{
      args: ['-p', '/usage'], cwd: expect.stringContaining('rh-agy-quota-'), files: [], stdinIgnored: true,
    }]);
  });

  test('shares one 0600 TTL cache across readQuotaReport and quotaCheckedSeat with injected clock, refreshes at TTL and window reset, and preserves unowned files', async () => {
    expect(QUOTA_CACHE_TTL_MS).toBeLessThan(QUOTA_STALE_MS);
    const f = fixture('90-left', true);
    configureAgySeats(f.home);
    let clock = Date.parse('2026-12-05T10:00:00.000Z');
    const resets5h = new Date(clock + 2 * HOUR).toISOString();
    const resets7d = new Date(clock + 84 * HOUR).toISOString();
    const agyState = join(f.home, 'agy-remaining');
    writeFileSync(agyState, '80');
    const bin = f.env.PATH.split(delimiter)[0]!;
    writeFixtureCommand(bin, 'agy', agyCatalogScript(['gemini-4-neon', 'claude-opus-5-5-high', 'gemini-4-carbon-high'], '1.5.21', `
  const fs = require('node:fs');
  fs.appendFileSync(${JSON.stringify(f.agyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
  const rem = fs.readFileSync(${JSON.stringify(agyState)}, 'utf8').trim();
  console.log('Gemini Models\\tWeekly Limit Remaining\\t' + rem + '%\\t${resets7d}');
  console.log('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t${resets5h}');
  console.log('Claude and GPT models\\tWeekly Limit Remaining\\t70%\\t${resets7d}');
  console.log('Claude and GPT models\\tFive Hour Limit Remaining\\t90%\\t${resets5h}');
  process.exit(0);
`));
    writeFixtureCommand(bin, 'codex', `
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === '--version') { console.log('codex-cli 99.0.0'); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
const out = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ id: m.id, result: {} });
  else if (m.method === 'model/list') out({ id: m.id, result: { data: [{ model: 'gpt-6.2-sol' }], nextCursor: null } });
  else if (m.method === 'config/read') out({ id: m.id, result: { config: { model: 'gpt-6.2-sol' } } });
  else if (m.method === 'account/rateLimits/read') {
    fs.appendFileSync(${JSON.stringify(f.log)}, 'read\\n');
    out({ id: m.id, result: { rateLimits: {
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: ${Date.parse(resets5h) / 1000} },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: ${Date.parse(resets7d) / 1000} },
      credits: null, planType: 'pro', rateLimitReachedType: null,
    } } });
  }
});`);
    const count = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    // Ten reads within the TTL interval spawn each provider once and write a 0600 repo-harness.quota.v1 cache.
    let last!: QuotaReport;
    for (let i = 0; i < 10; i += 1) {
      last = await readQuotaReport(f.env, 95, { now: () => clock });
      clock += 60_000;
    }
    expect([count(f.log), count(f.agyLog)]).toEqual([1, 1]);
    const cacheFile = quotaCachePath(f.env);
    expect(decodeQuotaReport(JSON.parse(readFileSync(cacheFile, 'utf8'))).read_at).toBe('2026-12-05T10:00:00.000Z');
    if (process.platform !== 'win32') expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    expect(formatQuotaReport(last)).toContain('(9m ago)');

    // Re-classifying at a stricter exhaustion line reuses the cache without probing.
    const stricter = await readQuotaReport(f.env, 10, { now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([1, 1]);
    expect(stricter.accounts.find(a => a.account === 'chatgpt')?.state).toBe('exhausted');

    // Advancing to the TTL boundary refreshes each provider once.
    clock = Date.parse('2026-12-05T10:00:00.000Z') + QUOTA_CACHE_TTL_MS;
    writeFileSync(agyState, '0');
    const refreshed = await readQuotaReport(f.env, 95, { now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([2, 2]);
    expect(refreshed.accounts.find(a => a.account === 'agy_gemini')?.state).toBe('exhausted');

    // quotaCheckedSeat reuses the shared cache (zero extra probes) and refuses an exhausted agy_gemini seat.
    const seats = JSON.parse(readFileSync(join(f.home, '.repo-harness', 'config.json'), 'utf8')).seats;
    const savedNow = Date.now;
    Date.now = () => clock;
    try {
      await expect(quotaCheckedSeat('worker-neon', seats, seats['worker-neon'], f.env, undefined))
        .rejects.toMatchObject({ code: 'seat_quota_exhausted', message: expect.stringContaining('agy_gemini') });
    } finally {
      Date.now = savedNow;
    }
    expect([count(f.log), count(f.agyLog)]).toEqual([2, 2]);

    // Crossing a cached window reset inside the TTL window triggers a fresh probe instead of post-reset unknown.
    clock = Date.parse(resets5h);
    const afterReset = await readQuotaReport(f.env, 95, { maxAgeMs: 4 * HOUR, now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([3, 3]);
    expect(afterReset.read_at).toBe(resets5h);

    // An unowned file at the cache path is preserved while live reads still succeed.
    const unowned = JSON.stringify({ owner: 'keep-me' });
    writeFileSync(cacheFile, unowned);
    const live = await readQuotaReport(f.env, 95, { maxAgeMs: 0, now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([4, 4]);
    expect(live.accounts.find(a => a.account === 'chatgpt')?.state).toBe('unknown');
    expect(readFileSync(cacheFile, 'utf8')).toBe(unowned);
  });

  test('different CODEX_HOME gets a live read under the same HOME and a partial refresh preserves another provider TTL', async () => {
    const f = fixture(null, true);
    let clock = Date.parse('2026-12-05T10:00:00.000Z');
    const resets5h = new Date(clock + 4 * HOUR).toISOString();
    const resets7d = new Date(clock + 84 * HOUR).toISOString();
    const profileA = join(f.home, 'codex-a');
    const profileB = join(f.home, 'codex-b');
    mkdirSync(profileA);
    mkdirSync(profileB);
    const bin = f.env.PATH.split(delimiter)[0]!;
    writeFixtureCommand(bin, 'codex', `
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === '--version') { console.log('codex-cli 99.0.0'); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
const out = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ id: m.id, result: {} });
  else if (m.method === 'model/list') out({ id: m.id, result: { data: [{ model: 'gpt-6.2-sol' }], nextCursor: null } });
  else if (m.method === 'config/read') out({ id: m.id, result: { config: { model: 'gpt-6.2-sol' } } });
  else if (m.method === 'account/rateLimits/read') {
    fs.appendFileSync(${JSON.stringify(f.log)}, (process.env.CODEX_HOME || 'default') + '\\n');
    const used = process.env.CODEX_HOME === ${JSON.stringify(profileB)} ? 97 : 10;
    out({ id: m.id, result: { rateLimits: {
      primary: { usedPercent: used, windowDurationMins: 300, resetsAt: ${Date.parse(resets5h) / 1000} },
      secondary: { usedPercent: used, windowDurationMins: 10080, resetsAt: ${Date.parse(resets7d) / 1000} },
      credits: null, planType: 'pro', rateLimitReachedType: null,
    } } });
  }
});`);
    writeFixtureCommand(bin, 'agy', agyCatalogScript(['gemini-4-neon', 'claude-opus-5-5-high', 'gemini-4-carbon-high'], '1.5.21', `
  require('node:fs').appendFileSync(${JSON.stringify(f.agyLog)}, 'usage\\n');
  console.log('Gemini Models\\tWeekly Limit Remaining\\t80%\\t${resets7d}');
  console.log('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t${resets5h}');
  console.log('Claude and GPT models\\tWeekly Limit Remaining\\t70%\\t${resets7d}');
  console.log('Claude and GPT models\\tFive Hour Limit Remaining\\t90%\\t${resets5h}');
  process.exit(0);
`));
    const count = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    // 1. Different CODEX_HOME under the same HOME must not reuse another profile's cached chatgpt reading.
    const envA = { ...f.env, CODEX_HOME: profileA };
    const envB = { ...f.env, CODEX_HOME: profileB };
    const reportA = await readQuotaReport(envA, 95, { now: () => clock });
    expect(reportA.accounts.find(a => a.account === 'chatgpt')?.state).toBe('normal');
    expect(count(f.log)).toBe(1);

    clock += 60_000;
    const reportB = await readQuotaReport(envB, 95, { now: () => clock });
    expect(reportB.accounts.find(a => a.account === 'chatgpt')?.state).toBe('exhausted');
    expect(count(f.log)).toBe(2);

    clock += 60_000;
    expect((await readQuotaReport(envB, 95, { now: () => clock })).accounts.find(a => a.account === 'chatgpt')?.state).toBe('exhausted');
    expect(count(f.log)).toBe(2);

    // 2. Partial refresh (enabling Antigravity at 10:14) must not extend Codex's 10:01 fetched_at past the 15 min TTL.
    clock = Date.parse('2026-12-05T10:14:00.000Z');
    configureAgySeats(f.home);
    await readQuotaReport(envB, 95, { now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([2, 1]);
    const midCache = decodeQuotaReport(JSON.parse(readFileSync(quotaCachePath(envB), 'utf8')));
    expect(midCache.cache?.chatgpt?.fetched_at).toBe('2026-12-05T10:01:00.000Z');
    expect(midCache.cache?.agy_gemini?.fetched_at).toBe('2026-12-05T10:14:00.000Z');

    // At 10:16, Codex is 15 min old (expired -> re-probed), while Agy is 2 min old (still cached).
    clock = Date.parse('2026-12-05T10:16:00.000Z');
    await readQuotaReport(envB, 95, { now: () => clock });
    expect([count(f.log), count(f.agyLog)]).toEqual([3, 1]);
  });

  test('skips default native agy seats in route preview and advisor when Antigravity is disabled in Hosts (#3694)', () => {
    const f = fixture('90-left', true);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex', 'pi'], uses: { docs: [], review: [] }, default_docs: null },
      seats: DEFAULT_SEATS_CONFIG,
    }));
    const nowSec = Math.floor(Date.now() / 1000);
    writeFileSync(join(f.home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({
      observed_at: new Date().toISOString(),
      rate_limits: {
        five_hour: { used_percentage: 20, resets_at: nowSec + 2 * 3600 },
        seven_day: { used_percentage: 85, resets_at: nowSec + 100 * 3600 },
      },
    }));
    const result = quota([], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('route simple_deep: none (Antigravity is disabled in Hosts; claude tight, reserved for advisor and orchestrator)');
    expect(result.stdout).toContain('route important_deep: none (claude tight, reserved for advisor and orchestrator; Antigravity is disabled in Hosts)');
    expect(result.stdout).toContain('route important_fast: worker (codex gpt-6.2-sol high; chatgpt normal, pace +9.4); skipped worker-neon: Antigravity is disabled in Hosts; skipped worker-opus: claude tight, reserved for advisor and orchestrator');
    expect(result.stdout).toContain('route frontend: none (claude tight, reserved for advisor and orchestrator; Antigravity is disabled in Hosts; frontend waits for claude or neon)');
    expect(result.stdout).toContain('advisor: none (Antigravity is disabled in Hosts)');
    const json = quota(['--json'], f.env);
    expect(json.status, json.stderr).toBe(0);
    expect(decodeQuotaReport(JSON.parse(json.stdout)).accounts.slice(2)).toEqual([
      { account: 'agy_gemini', source: 'agy_usage', state: 'unknown', reason: AGY_QUOTA_DISABLED_REASON, observed_at: null, windows: [] },
    ]);
    expect(existsSync(f.agyLog)).toBe(false);
  });

  test('google-ai-ultra reports unknown with no quota reader and does not query native agy', () => {
    const f = fixture(null, true);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: PI_GEMINI_SEATS }));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(decodeQuotaReport(JSON.parse(result.stdout)).accounts.slice(2)).toEqual([
      { account: 'google_ai_ultra', source: 'unavailable', state: 'unknown',
        reason: 'no Google AI Ultra quota reader', observed_at: null, windows: [] },
    ]);
    expect(existsSync(f.agyLog)).toBe(false);
  });

  test('rh quota exhausted marks google-ai-ultra used up until its reset, and routing skips its seats', () => {
    const f = fixture(null, true);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: PI_GEMINI_SEATS }));
    const markPath = join(f.home, '.repo-harness', 'quota', 'google-ai-ultra.json');
    const resetsAt = new Date(Math.ceil((Date.now() + 10 * 24 * HOUR) / 1000) * 1000);
    const marked = quota(['exhausted', 'google-ai-ultra', '--until', resetsAt.toISOString()], f.env);
    expect(marked.status, marked.stderr).toBe(0);
    expect(marked.stdout).toBe(`google-ai-ultra: used up until ${resetsAt.toISOString()}; routing skips its seats until then\n`);
    if (process.platform !== 'win32') expect(statSync(markPath).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(markPath, 'utf8')))).toEqual(['marked_at', 'resets_at']);

    const json = quota(['--json'], f.env);
    expect(json.status, json.stderr).toBe(0);
    const [ultra] = decodeQuotaReport(JSON.parse(json.stdout)).accounts.slice(2);
    expect(ultra).toMatchObject({ account: 'google_ai_ultra', source: 'operator_mark', state: 'exhausted', reason: 'no window of 10080 min' });
    expect(ultra!.windows).toMatchObject([{ window: 'monthly', window_minutes: 31 * 24 * 60, used_percent: 100, resets_at: resetsAt.toISOString(), state: 'exhausted' }]);
    const text = quota([], f.env);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('skipped worker-neon-deep: google_ai_ultra exhausted');
    expect(existsSync(f.agyLog)).toBe(false);

    const cleared = quota(['exhausted', 'google-ai-ultra', '--clear'], f.env);
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stdout).toBe('google-ai-ultra: mark removed\n');
    expect(existsSync(markPath)).toBe(false);
    expect(quota(['exhausted', 'google-ai-ultra', '--clear'], f.env).stdout).toBe('google-ai-ultra: no mark\n');
    expect(decodeQuotaReport(JSON.parse(quota(['--json'], f.env).stdout)).accounts.slice(2)).toEqual([
      { account: 'google_ai_ultra', source: 'unavailable', state: 'unknown',
        reason: 'no Google AI Ultra quota reader', observed_at: null, windows: [] },
    ]);
  });

  test('rh quota exhausted refuses other providers, relative or out-of-range instants, and mixed flags', () => {
    const f = fixture(null);
    const markPath = join(f.home, '.repo-harness', 'quota', 'google-ai-ultra.json');
    const inDays = (days: number) => new Date(Date.now() + days * 24 * HOUR).toISOString();
    for (const [args, message] of [
      [['exhausted', 'zai', '--until', inDays(1)], 'provider must be google-ai-ultra'],
      [['exhausted', 'google-ai-ultra'], 'give exactly one of --until or --clear'],
      [['exhausted', 'google-ai-ultra', '--until', inDays(1), '--clear'], 'give exactly one of --until or --clear'],
      [['exhausted', 'google-ai-ultra', '--until', '2027-01-01T00:00:00'], '--until must be an ISO 8601 instant with Z or an offset on a real calendar date'],
      [['exhausted', 'google-ai-ultra', '--until', 'tomorrow'], '--until must be an ISO 8601 instant with Z or an offset on a real calendar date'],
      [['exhausted', 'google-ai-ultra', '--until', '2027-02-29T00:00:00+08:00'], '--until must be an ISO 8601 instant with Z or an offset on a real calendar date'],
      [['exhausted', 'google-ai-ultra', '--until', inDays(-1)], 'google_ai_ultra_mark_invalid: resets_at must be after marked_at and within 31 days of it'],
      [['exhausted', 'google-ai-ultra', '--until', inDays(32)], 'google_ai_ultra_mark_invalid: resets_at must be after marked_at and within 31 days of it'],
    ] as const) {
      const result = quota([...args], f.env);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toBe(`rh quota exhausted: ${message}\n`);
    }
    expect(existsSync(markPath)).toBe(false);

    // A real date with an offset is stored as the same instant in UTC.
    const resetsMs = Math.ceil((Date.now() + 10 * 24 * HOUR) / 1000) * 1000;
    const hongKong = new Date(resetsMs + 8 * HOUR).toISOString().replace('.000Z', '+08:00');
    const marked = quota(['exhausted', 'google-ai-ultra', '--until', hongKong], f.env);
    expect(marked.status, marked.stderr).toBe(0);
    expect(JSON.parse(readFileSync(markPath, 'utf8')).resets_at).toBe(new Date(resetsMs).toISOString());
  });

  test('an invalid or expired google-ai-ultra mark never marks the account exhausted', async () => {
    const f = fixture(null);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: PI_GEMINI_SEATS }));
    const markPath = join(f.home, '.repo-harness', 'quota', 'google-ai-ultra.json');
    const read = async () => (await readQuotaReport(f.env, 100, { maxAgeMs: 0, extraAccounts: ['google_ai_ultra'] }))
      .accounts.find(account => account.account === 'google_ai_ultra');
    writeFileSync(markPath, JSON.stringify({ marked_at: new Date(Date.now() - 2 * HOUR).toISOString(), resets_at: new Date(Date.now() - HOUR).toISOString() }));
    expect(await read()).toMatchObject({ source: 'unavailable', state: 'unknown', reason: 'no Google AI Ultra quota reader' });
    for (const body of ['{', JSON.stringify({ resets_at: new Date(Date.now() + HOUR).toISOString() }),
      JSON.stringify({ marked_at: new Date().toISOString(), resets_at: new Date(Date.now() + HOUR).toISOString(), note: 'x' })]) {
      writeFileSync(markPath, body);
      expect(await read()).toMatchObject({ source: 'unavailable', state: 'unknown', reason: 'exhaustion mark invalid' });
    }
  });

  test('retired gemini-app Pi models have no quota account and are refused by seat decoding', () => {
    expect(seatAccount({ runtime: 'pi', model: 'gemini-app/other-model' })).toBeNull();
    expect(seatAccount({ runtime: 'pi', model: 'gemini-app/gemini-neon' })).toBeNull();
    expect(() => decodeSeatsConfig({ ...PI_GEMINI_SEATS, 'worker-neon': { ...PI_GEMINI_SEATS['worker-neon'], model: 'gemini-app/gemini-neon' } }))
      .toThrow('seats_config_invalid: seats.worker-neon.model');
  });

  test('does not start agy when no configured seat uses it', () => {
    const f = fixture(null, true);
    const seats = { ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'claude' as const, model: 'fable', effort: 'high' },
      'worker-neon': { ...DEFAULT_SEATS_CONFIG['worker-neon'], runtime: 'claude' as const, model: 'opus', effort: 'high' },
      'worker-neon-deep': null,
      'worker-light': null,
      routing: { ...DEFAULT_SEATS_CONFIG.routing,
        important_deep: ['worker-opus', 'worker-neon'], important_fast: ['worker', 'worker-neon', 'worker-opus'],
        simple_deep: ['worker-neon'], simple_fast: ['worker'] },
    };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(decodeQuotaReport(JSON.parse(result.stdout)).accounts.map(account => account.account)).toEqual(['claude', 'chatgpt']);
    expect(existsSync(f.agyLog)).toBe(false);
  });
  test('the stored exhaustion line decides whether a 95% window blocks the gatekeeper (#2909)', () => {
    const f = fixture('exhausted');
    // An absent seats section reads as the defaults, so the host line is 95: this window is exhausted and refuses.
    expect((JSON.parse(quota(['--json'], f.env).stdout) as QuotaReport).accounts[1]).toMatchObject({ state: 'exhausted' });
    const blocked = seatsArgv(['gatekeeper', '--pr', '2262', '--json'], f.env);
    expect([blocked.status, JSON.parse(blocked.stderr).error]).toEqual([1, 'seat_quota_exhausted']);
    const gatekeeper = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG, gatekeeper,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, exhausted_at_or_above_used: 100 } } }));
    const report = JSON.parse(quota(['--json'], f.env).stdout) as QuotaReport;
    // The same 95% weekly window is now tight: over the headroom and pace rules, below the exhaustion line.
    expect(report.accounts[1]?.state).toBe('tight');
    expect(report.accounts[1]?.windows.find(window => window.window === 'secondary')).toMatchObject({ state: 'tight', used_percent: 95 });
    const launched = seatsArgv(['gatekeeper', '--pr', '2262', '--json'], f.env);
    expect(launched.status, launched.stderr).toBe(0);
    expect(JSON.parse(launched.stdout).argv).toContain('gpt-6.2-sol');
  });

  test('reads the capture file and one app-server rateLimits read, grouped by account', () => {
    const f = fixture('90-left');
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG,
      'worker-deep': { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: 'medium' },
      'worker-neon': { ...DEFAULT_SEATS_CONFIG['worker-neon'], runtime: 'claude', model: 'opus', effort: 'high' },
      'worker-neon-deep': null,
      'worker-light': null,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: null },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_deep: ['worker-opus', 'worker-neon', 'worker-deep'], important_fast: ['worker-opus', 'worker-neon', 'worker'], simple_deep: ['worker-deep'], simple_fast: ['worker'] },
    } }));
    const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
    writeFileSync(join(f.home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({ observed_at: new Date().toISOString(), rate_limits: {
      five_hour: { used_percentage: 97, resets_at: resetsAt }, seven_day: { used_percentage: 95, resets_at: resetsAt },
    } }));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as QuotaReport;
    expect(decodeQuotaReport(report)).toBe(report);
    expect(report.accounts.map(account => [account.account, account.state])).toEqual([['claude', 'exhausted'], ['chatgpt', 'normal']]);
    expect(report.accounts[1]).toMatchObject({ source: 'codex_app_server', codex: { plan_type: 'pro', credits: { balance: '34410.83' } } });
    const calls = readFileSync(f.log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { argv: string[]; message: Record<string, unknown> });
    expect(calls.every(call => call.argv.join(' ') === 'app-server')).toBe(true);
    expect(calls.map(call => call.message)).toEqual([
      { method: 'initialize', id: 0, params: { clientInfo: { name: 'repo-harness', version: expect.any(String) } } },
      { method: 'initialized' },
      { method: 'account/rateLimits/read', id: 1 },
    ]);
    const text = quota([], f.env);
    expect(text.status).toBe(0);
    const lines = text.stdout.trim().split('\n');
    expect(lines.slice(0, 2).map(line => line.split(' | ')[0])).toEqual(['claude: exhausted', 'chatgpt: normal']);
    expect(lines.slice(2, 4)).toEqual(['claude mode: saving (5% left < 20%)', 'codex mode: normal (90% left)']);
    for (const expected of ['route simple_fast: worker (codex gpt-6.2-sol high',
      'route simple_deep: worker-deep (pi magpie/codex/gpt-6.2-sol medium',
      'gatekeeper: gatekeeper (codex gpt-6.2-sol high',
      'advisor: advisor (pi magpie/codex/gpt-6.2-sol)']) expect(text.stdout).toContain(expected);
    expect(lines.slice(4).map(line => line.split(':')[0])).toEqual(['route important_deep', 'route important_fast', 'route simple_deep', 'route simple_fast', 'route frontend', 'explorer', 'gatekeeper', 'gatekeeper-light', 'reviewer', 'advisor']);
  });

  test('the stored all credit mode reports ChatGPT normal above the primary window threshold', () => {
    const f = fixture('primary-exhausted');
    const magpieLog = fixtureMagpie(f.env, JSON.stringify([magpieSubscription(Date.now())]));
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: 'all', codex_credit_floor: 0 } } }));
    const result = quota([], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('chatgpt: normal | available credits cover usage | primary exhausted 97% used');
    expect(result.stdout).toContain('gatekeeper: gatekeeper (codex gpt-6.2-sol high; chatgpt normal)');
    expect(existsSync(magpieLog)).toBe(false);
  });

  test('Magpie supplies the credit balance and weekly reset when the native read fails', () => {
    const f = fixture('error');
    const card = magpieSubscription(Date.now());
    const magpieLog = fixtureMagpie(f.env, JSON.stringify([card]));
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: 'all', codex_credit_floor: 0 } } }));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    const report = decodeQuotaReport(JSON.parse(result.stdout));
    expect(report.accounts[1]).toMatchObject({
      account: 'chatgpt', source: 'magpie_quota', state: 'normal', reason: 'available credits cover usage',
      observed_at: new Date(card.readAt).toISOString(),
      windows: [{ window: 'weekly', used_percent: 97, resets_at: new Date(card.windows[0]!.resetsAt!).toISOString() }],
      codex: { credits: { balance: '12.50', has_credits: true, unlimited: false } },
    });
    expect(JSON.parse(readFileSync(magpieLog, 'utf8'))).toEqual(['quota', 'codex', '--json']);
    expect(result.stdout + result.stderr).not.toMatch(/private-magpie|Image generation/);
  });

  test('Magpie preserves a stale exhausted weekly window when it omits the credit balance', () => {
    const f = fixture(null);
    const card = { ...magpieSubscription(Date.now() - HOUR), balance: undefined };
    fixtureMagpie(f.env, JSON.stringify([card]));
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(decodeQuotaReport(JSON.parse(result.stdout)).accounts[1]).toMatchObject({
      account: 'chatgpt', source: 'magpie_quota', state: 'exhausted',
      windows: [{ window: 'weekly', resets_at: new Date(card.windows[0]!.resetsAt!).toISOString() }],
      codex: { credits: null },
    });
  });

  test.each(['empty', 'malformed', 'ambiguous', 'stale', 'failed'] as const)('Magpie %s leaves ChatGPT unknown when Codex is absent', mode => {
    const f = fixture(null);
    const card = mode === 'stale' ? magpieSubscription(Date.now() - HOUR, 94) : magpieSubscription(Date.now());
    const output = mode === 'malformed' ? 'private-magpie-error'
      : JSON.stringify(mode === 'empty' ? [] : mode === 'ambiguous' ? [card, card] : [card]);
    fixtureMagpie(f.env, output, mode === 'failed' ? 2 : 0);
    const result = quota(['--json'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(decodeQuotaReport(JSON.parse(result.stdout)).accounts[1]).toMatchObject({
      account: 'chatgpt', state: 'unknown', reason: mode === 'stale' ? 'reading older than 30 min' : 'codex not on PATH',
    });
    expect(result.stdout + result.stderr).not.toContain('private-magpie');
  });

  test('the stored review credit mode routes the gatekeeper on credits and keeps the account line exhausted', () => {
    const f = fixture('exhausted');
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
    const lines = () => quota([], f.env).stdout.trim().split('\n');
    const selected = (text: string[]) => text.filter(line => line.startsWith('gatekeeper:') || line.startsWith('route important_deep:'));
    expect(selected(lines())).toEqual([
      'route important_deep: worker-opus (claude opus high; claude unknown); skipped worker-neon-deep: Antigravity is disabled in Hosts',
      'gatekeeper: none (chatgpt exhausted)',
    ]);
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: 'review', codex_credit_floor: 2000 } } }));
    const granted = lines();
    expect(selected(granted)).toEqual([
      'route important_deep: worker-opus (claude opus high; claude unknown); skipped worker-neon-deep: Antigravity is disabled in Hosts',
      'gatekeeper: gatekeeper (codex gpt-6.2-sol high; chatgpt exhausted, on credits)',
    ]);
    expect(granted.find(line => line.startsWith('chatgpt:'))).toStartWith('chatgpt: exhausted');
  });

  test.each([
    [null, 'codex not on PATH'],
    ['error', 'account/rateLimits/read error: not logged in'],
    ['exit', 'codex app-server exited (3) before the response'],
  ])('codex mode %p is an unknown account with its reason and exit 0', (mode, reason) => {
    const f = fixture(mode);
    const result = quota(['--json'], f.env);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as QuotaReport;
    expect(report.accounts.map(account => [account.account, account.state, account.reason])).toEqual([
      ['claude', 'unknown', 'no capture'], ['chatgpt', 'unknown', reason],
    ]);
  });

  test('absent seats resolve quota routes and seat pool from detected Pi+Magpie hosts without inventing unavailable hosts (#4031)', () => {
    const f = fixture(null, true);
    mkdirSync(join(f.home, '.pi', 'agent', 'extensions'), { recursive: true });
    writeFileSync(join(f.home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
    const writeZaiPi = (ready: boolean) => writePiFixture(f.bin, `
const args = process.argv.slice(2).join(' ');
if (args === 'list') { console.log('No packages installed.'); process.exit(0); }
if (args === 'auth check --provider zai --json --no-refresh') {
  console.log(JSON.stringify(${ready ? "{ status: 'ready', provider: 'zai', authType: 'api_key' }" : "{ status: 'not_ready', provider: 'zai', reason: 'credentials_not_configured' }"}));
  process.exit(${ready ? 0 : 1});
}
process.exit(0);
`);
    // Unauthenticated Z.ai skips zai/glm-5.3-flash and falls through to Pi+Magpie for worker-light.
    writeZaiPi(false);
    const text = quota([], f.env);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('route simple_deep: none (No detected host can serve the default worker-opus seat');
    expect(text.stdout).toContain('route important_fast: worker (pi magpie/codex/gpt-6.2-sol high');
    expect(text.stdout).toContain('route simple_fast: worker-light (pi magpie/group/deepseek-v4.1-flash;');
    expect(text.stdout).toContain('gatekeeper: gatekeeper (pi magpie/codex/gpt-6.2-sol high');
    expect(text.stdout).toContain('reviewer: none (No detected host can serve the default reviewer seat');
    expect(text.stdout).toContain('advisor: none (No detected host can serve the default advisor seat');
    expect(existsSync(f.agyLog)).toBe(false);

    const poolResult = spawnSync(process.execPath, [CLI, 'seats', 'pool', '--json'], { env: f.env, encoding: 'utf8', timeout: 40_000 });
    expect(poolResult.status, poolResult.stderr).toBe(0);
    const pool = decodeSeatPool(JSON.parse(poolResult.stdout));
    expect(pool.seats.find(row => row.seat === 'worker')?.configured).toMatchObject({ in_pool: true, reason: 'available' });
    expect(pool.seats.find(row => row.seat === 'worker-light')?.excluded).toContainEqual(expect.objectContaining({ model: 'zai/glm-5.3-flash', status: 'signed_out' }));
    expect(pool.seats.find(row => row.seat === 'reviewer')?.configured).toMatchObject({ in_pool: false, reason: 'no_model' });

    // Once Pi confirms Z.ai authentication, worker-light selects zai/glm-5.3-flash.
    writeZaiPi(true);
    const zaiReady = quota([], f.env);
    expect(zaiReady.status, zaiReady.stderr).toBe(0);
    expect(zaiReady.stdout).toContain('route simple_fast: worker-light (pi zai/glm-5.3-flash;');
  });

  test('a custom agy Claude worker seat adds its agy_other quota row, routes important_deep, and enters the seat pool (#3958)', () => {
    const f = fixture(null);
    const workerClaude = {
      runtime: 'agy' as const,
      model: 'claude-opus-5-5-high',
      advisor_model: null,
      effort: null,
      tools: ['edit', 'gh', 'net', 'read', 'shell'] as const,
      fleet: [] as const,
    };
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      custom: { 'worker-claude': workerClaude },
      routing: {
        ...DEFAULT_SEATS_CONFIG.routing,
        important_deep: ['worker-claude', 'worker-opus'] as const,
      },
    };
    writeFileSync(join(f.home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex', 'pi'], uses: { docs: [], review: [] }, default_docs: null },
      seats,
    }));
    const report = JSON.parse(quota(['--json'], f.env).stdout) as QuotaReport;
    expect(report.accounts.map(account => account.account)).toContain('agy_other');
    const text = quota([], f.env).stdout;
    expect(text).toContain('agy_other: unknown');

    const routes = formatSeatRoutes(seats, seatAccountQuotas(report.accounts, seats.routing), undefined, ['antigravity', 'claude', 'codex', 'pi']);
    expect(routes).toContain('route important_deep: worker-claude (agy claude-opus-5-5-high; agy_other unknown)');

    const pool = decodeSeatPool(buildSeatPool(seats, [
      emptySeatPoolProbe('claude', 'not_installed'),
      emptySeatPoolProbe('codex', 'not_installed'),
      emptySeatPoolProbe('agy', 'not_installed'),
      emptySeatPoolProbe('pi', 'not_installed'),
    ], '2026-12-05T08:00:00.000Z'));
    expect(pool.seats.find(row => row.seat === 'worker-claude')?.configured.field).toBe('seats.custom.worker-claude.model');
  });
});

describe('repo-harness-hook statusline', () => {
  test('copies rate_limits unchanged with a new observed_at, prints the line, and keeps the old capture otherwise', () => {
    const f = fixture(null);
    const capture = join(f.home, '.repo-harness', 'quota', 'claude.json');
    rmSync(join(f.home, '.repo-harness'), { recursive: true });
    const resetsAt = Math.floor(Date.now() / 1000);
    const fiveHour = { used_percentage: 12.4, resets_at: resetsAt + 2 * 3600 }, sevenDay = { used_percentage: 30, resets_at: resetsAt + 100 * 3600 };
    const statusline = (stdin: string, args: string[] = []) => spawnSync(process.execPath, [HOOK_ENTRY, 'statusline', ...args], { cwd: tmpdir(), env: f.env, input: stdin, encoding: 'utf8', timeout: 40_000 });
    const rows: Array<[string, string, string[], number, string, Record<string, unknown> | 'kept']> = [
      // [case, stdin, extra argv, exit, stdout, written rate_limits or 'kept']
      ['both windows and an undocumented key', JSON.stringify({ session_id: 's', rate_limits: { five_hour: fiveHour, seven_day: sevenDay, other: { x: 1 } } }), [], 0, '5h 12% · 7d 30%\n', { five_hour: fiveHour, seven_day: sevenDay, other: { x: 1 } }],
      ['one window', JSON.stringify({ rate_limits: { seven_day: sevenDay } }), [], 0, '7d 30%\n', { seven_day: sevenDay }],
      ['no rate_limits', JSON.stringify({ session_id: 's' }), [], 0, '\n', 'kept'],
      ['empty stdin', '', [], 0, '\n', 'kept'],
      ['rate_limits not an object', JSON.stringify({ rate_limits: 'x' }), [], 1, '', 'kept'],
      ['stdin not JSON', '{', [], 1, '', 'kept'],
      ['an extra argument', JSON.stringify({ rate_limits: { seven_day: sevenDay } }), ['--json'], 2, '', 'kept'],
    ];
    let previous = '';
    for (const [name, stdin, args, exit, stdout, written] of rows) {
      const before = Date.now();
      const result = statusline(stdin, args);
      expect([name, result.status, result.stdout], result.stderr).toEqual([name, exit, stdout]);
      const text = readFileSync(capture, 'utf8');
      if (written === 'kept') {
        expect([name, text]).toEqual([name, previous]);
        continue;
      }
      const value = JSON.parse(text) as { observed_at: string; rate_limits: unknown };
      expect([name, Object.keys(value), value.rate_limits]).toEqual([name, ['observed_at', 'rate_limits'], written]);
      expect(Date.parse(value.observed_at)).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
      expect(decodeClaudeQuotaCapture(value).reason).toBeNull();
      if (process.platform !== 'win32') expect(statSync(capture).mode & 0o777).toBe(0o600);
      previous = text;
    }
    expect(statusline(JSON.stringify({ rate_limits: 'x' })).stderr).toBe('repo-harness-hook statusline: capture not written: rate_limits is not an object\n');
    // The Q1 reader accepts the capture that the writer wrote.
    const report = JSON.parse(quota(['--json'], f.env).stdout) as QuotaReport;
    expect(report.accounts[0]).toMatchObject({ account: 'claude', state: 'normal', observed_at: JSON.parse(previous).observed_at, windows: [{ window: 'five_hour', state: 'absent', reason: 'five_hour absent' }, { window: 'seven_day', state: 'normal', used_percent: 30, reason: null }] });
  });
});
