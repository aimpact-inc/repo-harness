import { accountCoveredByCredits, fiveHourQuotaState, weeklyQuotaPace, weeklyQuotaState, weeklyRemainingPercent, type QuotaAccount, type QuotaAccountReport, type QuotaState, type QuotaWindowState } from './quota';
import { catalogSeatAccount } from './model-catalog';
import { SHIPPED_MODEL_IDS } from './recommended-models';
import type { SeatOverridesV1 } from './seat-overrides';
import { ROUTING_CLASSES, SEAT_RUNTIMES, frontendSeatModelFamily, getSeatConfig, isBuiltinSeatId, isCouncilSeat, isReviewSeat, isRoutingClassSubstitutionEligible, isSeatId, seatConfigField, seatHostId, unavailablePiSeat, type BuiltinSeatId, type CodexCreditMode, type OptionalSeatId, type RoutingClass, type SeatConfigV1, type SeatId, type SeatRoutingV1, type SeatsConfigV1 } from './seats-settings';

/** Built-in seats with no detected host when `config.seats` is absent (#4031). */
export type UnavailableDefaultSeats = Readonly<Partial<Record<BuiltinSeatId, string>>>;
export const EMPTY_UNAVAILABLE_DEFAULTS: UnavailableDefaultSeats = Object.freeze({});

/** Return the fail-closed reason when an implicit default seat has no detected host and no active override. */
export function unavailableDefaultSeatReason(
  id: SeatId,
  unavailable?: UnavailableDefaultSeats,
  overrides?: SeatOverridesV1,
): string | null {
  if (!isBuiltinSeatId(id)) return null;
  const override = overrides?.[id];
  if (override !== undefined && override.active !== false) return null;
  return unavailable?.[id] ?? null;
}

interface AccountQuota {
  readonly state: QuotaState;
  readonly remaining: number | null;
  readonly pace?: number | null;
  readonly weekly_state?: QuotaState;
  readonly five_hour_state?: QuotaWindowState;
  readonly credits_covered?: boolean;
}
export type RunningWorkersByAccount = Readonly<Partial<Record<QuotaAccount, number>>>;
export interface SeatAccountQuotas {
  readonly claude: AccountQuota & { readonly mode: 'hyper' | 'normal' | 'saving' | 'unknown' };
  /** `credits`: the owner's credit mode where it acts now (#2630); `off` unless the account is exhausted and has credits at or above the floor. */
  readonly chatgpt: AccountQuota & { readonly mode: 'normal' | 'unknown'; readonly credits: CodexCreditMode };
  readonly agy_gemini: AccountQuota;
  readonly agy_other: AccountQuota;
  readonly antigravity_acp: AccountQuota;
  readonly gemini_app: AccountQuota;
}

/**
 * The credit mode acts only on an exhausted account that reports credits at or above the floor. The provider is the
 * authority for the balance: `unlimited` is at or above any floor, so it passes. A balance that is missing or not a
 * finite number fails closed at every floor, 0 included.
 */
function codexCreditMode(account: QuotaAccountReport | undefined, routing: SeatRoutingV1): CodexCreditMode {
  const credits = account?.codex?.credits;
  if (routing.codex_credit_mode === 'off' || account?.state !== 'exhausted' || credits === null || credits === undefined) return 'off';
  if (credits.unlimited) return routing.codex_credit_mode;
  if (!credits.has_credits || credits.balance === null || credits.balance.trim() === '') return 'off';
  const balance = Number(credits.balance);
  return Number.isFinite(balance) && balance >= routing.codex_credit_floor ? routing.codex_credit_mode : 'off';
}

/** Modes depend on weekly remaining quota, never on pace or elapsed week time. Claude saving wins over hyper below its own threshold. */
export function seatAccountQuotas(accounts: readonly QuotaAccountReport[], routing: SeatRoutingV1): SeatAccountQuotas {
  const quota = (id: QuotaAccount): AccountQuota => {
    const account = accounts.find(account => account.account === id);
    const covered = accountCoveredByCredits(account);
    return {
      state: account?.state ?? 'unknown',
      remaining: weeklyRemainingPercent(account),
      pace: weeklyQuotaPace(account),
      weekly_state: weeklyQuotaState(account),
      five_hour_state: fiveHourQuotaState(account),
      ...(covered ? { credits_covered: true } : {}),
    };
  };
  const claude = quota('claude'), chatgpt = quota('chatgpt');
  return {
    claude: { ...claude, mode: claude.remaining === null ? 'unknown' : claude.remaining < routing.claude_saving_below_remaining ? 'saving'
      : claude.remaining >= routing.claude_hyper_at_or_above_remaining ? 'hyper' : 'normal' },
    chatgpt: { ...chatgpt, credits: codexCreditMode(accounts.find(account => account.account === 'chatgpt'), routing),
      mode: chatgpt.remaining === null ? 'unknown' : 'normal' },
    agy_gemini: quota('agy_gemini'),
    agy_other: quota('agy_other'),
    antigravity_acp: quota('antigravity_acp'),
    gemini_app: quota('gemini_app'),
  };
}

/** `null` is a Codex turn that is no seat, such as the operator cleanup investigation: only `all` covers it. */
export const creditsCover = (id: SeatId | null, quota: SeatAccountQuotas): boolean =>
  quota.chatgpt.credits === 'all' || quota.chatgpt.credits === 'review' && id !== null && isReviewSeat(id);

export const claudeReserved = (quota: SeatAccountQuotas): boolean => quota.claude.mode === 'saving' || quota.claude.state === 'exhausted';

const CLAUDE_CONTROL_MODEL = { model: 'opus', effort: 'high' } as const;

export function seatAccount(seat: Pick<SeatConfigV1, 'runtime' | 'model'>): QuotaAccount | null {
  return catalogSeatAccount(seat);
}

function isAgyAccount(account: QuotaAccount | null): boolean {
  return account === 'agy_gemini' || account === 'agy_other';
}

/** Why a native `agy` seat is unavailable under `agents.enabled`, or null when allowed or unchecked. */
export function disabledAgySeat(seat: Pick<SeatConfigV1, 'runtime'>, enabledRuntimes?: readonly string[]): string | null {
  return seat.runtime === 'agy' && enabledRuntimes !== undefined && !enabledRuntimes.includes(seatHostId('agy'))
    ? 'Antigravity is disabled in Hosts'
    : null;
}

export const seatOnCredits = (id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): boolean => seatAccount(seat) === 'chatgpt' && creditsCover(id, quota);

/** The account state that routes and launches the seat: a seat on credits is `tight`, so it is available and its line warns. */
export function seatState(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): QuotaState | null {
  const account = seatAccount(seat);
  return account === null ? null : seatOnCredits(id, seat, quota) ? 'tight' : quota[account].state;
}

/**
 * One model projection serves the launch argv and the human dispatch lines. The advisor takes its config entry in
 * hyper mode for its route. Claude hyper routes workers as normal.
 */
export function effectiveSeatConfig<Id extends Exclude<BuiltinSeatId, OptionalSeatId>>(id: Id, seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatConfigV1;
export function effectiveSeatConfig(id: SeatId, seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatConfigV1 | null;
export function effectiveSeatConfig(id: SeatId, seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatConfigV1 | null {
  const configured = getSeatConfig(seats, id);
  if (configured === null || isCouncilSeat(id) || overrides?.[id] !== undefined) return configured;
  const seat = configured.runtime === 'claude' && quota.claude.mode === 'saving' ? { ...configured, advisor_model: null } : configured;
  if (seat.runtime === 'claude') {
    const reserved = claudeReserved(quota);
    if (id === 'orchestrator' ? reserved : id === 'advisor' && (reserved || quota.claude.mode !== 'hyper')) {
      return { ...seat, ...CLAUDE_CONTROL_MODEL };
    }
  }
  return seat;
}

/**
 * The model text that may leave the launch argv (#3250). A user-set id is free text that a pasted secret can fill, so a claim,
 * a route line or a refusal shows an id only when it is a shipped id (`SHIPPED_MODEL_IDS`), and else the seat field. The argv keeps the raw id.
 */
export const shownModel = (field: string, model: string | null): string =>
  model === null ? 'default' : SHIPPED_MODEL_IDS.has(model) ? model : field;
const modelText = (field: string, seat: { readonly model: string | null; readonly effort: string | null }): string =>
  [shownModel(field, seat.model), seat.effort].filter(value => value !== null).join(' ');
const launchText = (id: SeatId, seat: SeatConfigV1, overrides?: SeatOverridesV1): string => {
  const base = `${seat.runtime} ${modelText(seatConfigField(id, 'model'), seat)}`;
  return overrides?.[id] === undefined ? base : `${base}; owner override`;
};

function accountText(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): string | null {
  const account = seatAccount(seat);
  const credits = seatOnCredits(id, seat, quota) ? ', on credits' : '';
  const reserved = account === 'claude' && claudeReserved(quota) ? ', reserved for advisor and orchestrator' : '';
  return account === null ? null : `${account} ${quota[account].state}${credits}${reserved}`;
}

/** Why the seat cannot take work now, or its account line: an unavailable Pi provider comes first (#2769). */
function blockText(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas, routing: SeatRoutingV1): string | null {
  return unavailablePiSeat(seat, routing) ?? accountText(id, seat, quota);
}

export function formatSeatModes(seats: SeatsConfigV1, quota: SeatAccountQuotas): string {
  const { claude_saving_below_remaining: saving, claude_hyper_at_or_above_remaining: hyper } = seats.routing;
  const weekly = (account: AccountQuota): string => account.remaining === null ? 'weekly quota unavailable' : `${account.remaining}% left`;
  const bounds = { saving: ` < ${saving}%`, hyper: ` >= ${hyper}%`, normal: ` >= ${saving}% and < ${hyper}%`, unknown: '' }[quota.claude.mode];
  return [
    `claude mode: ${quota.claude.mode} (${weekly(quota.claude)}${bounds})`,
    `codex mode: ${quota.chatgpt.mode} (${weekly(quota.chatgpt)})`,
  ].join('\n');
}

export const isSeatProviderUnavailable = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'seat_provider_unavailable';

const SUBSTITUTION_REASONS = ['seat_provider_unavailable', 'Pi exited with unknown provider'] as const;
const PUBLIC_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function seatRouteLabel(id: SeatId, seat: SeatConfigV1): string {
  const effort = PUBLIC_EFFORTS.find(value => value === seat.effort);
  return [seat.runtime, shownModel(seatConfigField(id, 'model'), seat.model), effort].filter(value => value !== undefined).join(' ');
}

export interface SeatSubstitution {
  readonly seat: SeatId;
  readonly configured: string;
  readonly used: string;
  readonly reason: typeof SUBSTITUTION_REASONS[number];
}

export function seatSubstitution(id: SeatId, configured: SeatConfigV1, used: SeatConfigV1, reason: string): SeatSubstitution {
  return { seat: id, configured: seatRouteLabel(id, configured), used: seatRouteLabel(id, used),
    reason: SUBSTITUTION_REASONS.find(value => value === reason) ?? 'seat_provider_unavailable' };
}

export const formatSeatSubstitution = (change: SeatSubstitution): string =>
  `Seat substitution: ${change.seat} | ${change.configured} | ${change.used} | ${change.reason}`;

export function parseSeatSubstitution(line: string): SeatSubstitution | null {
  if (!line.startsWith('Seat substitution: ')) return null;
  const parts = line.slice('Seat substitution: '.length).split(' | ');
  if (parts.length !== 4) return null;
  const [seat, configured, used, reason] = parts;
  const id = seat !== undefined && isSeatId(seat) ? seat : undefined;
  const cause = SUBSTITUTION_REASONS.find(value => value === reason);
  if (id === undefined || cause === undefined || configured === undefined || used === undefined) return null;
  const validRoute = (route: string) => {
    const [runtime, model, effort, extra] = route.split(' ');
    return SEAT_RUNTIMES.some(value => value === runtime) && model !== undefined
      && (SHIPPED_MODEL_IDS.has(model) || model === 'default' || model === seatConfigField(id, 'model'))
      && (effort === undefined || PUBLIC_EFFORTS.some(value => value === effort)) && extra === undefined;
  };
  return validRoute(configured) && validRoute(used) ? { seat: id, configured, used, reason: cause } : null;
}

export type SeatRouteV1 =
  | { readonly id: SeatId; readonly seat: SeatConfigV1; readonly line: string; readonly substitution?: SeatSubstitution }
  | { readonly id: null; readonly line: string };

export type SeatModelCheck = (id: SeatId, seat: SeatConfigV1) => string | null;
export type SeatPoolFallback = (id: SeatId, seat: SeatConfigV1, accept: (candidate: SeatConfigV1) => boolean) => SeatConfigV1 | undefined;

interface WorkerRankKey {
  /** 0 = healthy metered (`surplus`/`normal`), 1 = `tight`/on credits, 2 = no quota account, 3 = `unknown`. */
  readonly tier: 0 | 1 | 2 | 3;
  /** Running workers on the account; weekly `surplus` gets a `-1` offset so surplus leads at equal load while still spreading across waves. */
  readonly load: number;
  /** Weekly pace (`used - elapsed`), lower is better; `0` when unmeasured. */
  readonly pace: number;
  readonly index: number;
}

/** True when a worker seat's 5-hour window is tight or exhausted without Codex credits covering usage (#3972). */
function workerFiveHourBlock(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): 'tight' | 'exhausted' | null {
  const account = seatAccount(seat);
  if (account === null || seatOnCredits(id, seat, quota) || quota[account].credits_covered === true) return null;
  const state = quota[account].five_hour_state;
  return state === 'tight' || state === 'exhausted' ? state : null;
}

/** Effective state for worker ranking: a healthy 5-hour window (`normal`) does not hide weekly `surplus`. */
function workerRankState(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): QuotaState | null {
  const state = seatState(id, seat, quota);
  if (state !== 'normal') return state;
  const account = seatAccount(seat);
  if (account !== null && quota[account].credits_covered !== true && quota[account].weekly_state === 'surplus') return 'surplus';
  return state;
}

function workerExcludedReason(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas, modelBlock: string | null): string | null {
  if (modelBlock !== null) return modelBlock;
  const account = seatAccount(seat);
  if (account === null) return null;
  const reserved = account === 'claude' && claudeReserved(quota);
  if (seatState(id, seat, quota) === 'exhausted') return accountText(id, seat, quota);
  const fiveHour = workerFiveHourBlock(id, seat, quota);
  if (fiveHour !== null) return `${account} 5h ${fiveHour}${reserved ? ', reserved for advisor and orchestrator' : ''}`;
  if (reserved) return accountText(id, seat, quota);
  return null;
}

/** True when a worker seat passes quota eligibility (not exhausted, not reserved Claude, not 5-hour tight or exhausted). */
export function workerQuotaEligible(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): boolean {
  return workerExcludedReason(id, seat, quota, null) === null;
}

function workerRankKey(
  id: SeatId,
  seat: SeatConfigV1,
  quota: SeatAccountQuotas,
  runningWorkers: RunningWorkersByAccount,
  index: number,
): WorkerRankKey {
  const account = seatAccount(seat);
  const state = workerRankState(id, seat, quota);
  const running = account === null ? 0 : Math.max(0, runningWorkers[account] ?? 0);
  if (state === 'surplus' || state === 'normal') {
    const pace = account === null ? 0 : (quota[account].pace ?? 0);
    return { tier: 0, load: running - (state === 'surplus' ? 1 : 0), pace, index };
  }
  if (state === 'tight') {
    const pace = account === null ? 0 : (quota[account].pace ?? 0);
    return { tier: 1, load: running, pace, index };
  }
  if (state === null) return { tier: 2, load: 0, pace: 0, index };
  return { tier: 3, load: running, pace: 0, index };
}

function compareWorkerRank(left: WorkerRankKey, right: WorkerRankKey): number {
  return left.tier - right.tier || left.load - right.load || left.pace - right.pace || left.index - right.index;
}

/**
 * Rank eligible worker pool fallback candidates for a single blocked seat (#3925, #3972).
 * Known metered accounts rank by the shared quota key (`surplus > normal > tight`, running workers,
 * weekly pace); candidates without quota data (`unknown` or unmetered) stay in configured pool order
 * so an unknown subscription account is not downgraded to a Flash API entry.
 */
export function rankWorkerPoolFallback(
  id: SeatId,
  candidates: readonly SeatConfigV1[],
  quota: SeatAccountQuotas,
  runningWorkers: RunningWorkersByAccount = {},
): SeatConfigV1[] {
  return candidates
    .map((seat, index) => {
      const rank = workerRankKey(id, seat, quota, runningWorkers, index);
      const poolRank: WorkerRankKey = rank.tier <= 1 ? rank : { tier: 2, load: 0, pace: 0, index };
      return { seat, rank: poolRank };
    })
    .sort((left, right) => compareWorkerRank(left.rank, right.rank))
    .map(entry => entry.seat);
}

function formatPace(pace: number): string {
  const value = pace === 0 ? 0 : pace;
  return `pace ${value > 0 ? '+' : ''}${value}`;
}

function workerSelectedSuffix(
  id: SeatId,
  seat: SeatConfigV1,
  quota: SeatAccountQuotas,
  runningWorkers: RunningWorkersByAccount | undefined,
  overrides?: SeatOverridesV1,
): string {
  const account = seatAccount(seat);
  if (account === null) return overrides?.[id] !== undefined ? '; quota untracked' : '; no quota data';
  // Only dispatch knows the running workers; a route line without counts (rh quota) shows none.
  const running = runningWorkers === undefined ? null : `${Math.max(0, runningWorkers[account] ?? 0)} running`;
  if (seatOnCredits(id, seat, quota)) {
    const pace = quota[account].pace ?? null;
    const parts = [`${account} ${quota[account].state}`, 'on credits'];
    if (pace !== null) parts.push(formatPace(pace));
    if (running !== null) parts.push(running);
    return `; ${parts.join(', ')}`;
  }
  const rankState = workerRankState(id, seat, quota) ?? quota[account].state;
  const parts = [`${account} ${rankState}`];
  const pace = rankState === 'unknown' ? null : (quota[account].pace ?? null);
  if (pace !== null) parts.push(formatPace(pace));
  if (running !== null) parts.push(running);
  return `; ${parts.join(', ')}`;
}

/**
 * The seat for one task class: the one source of the `route` line and of dispatch.
 * Evaluates only the user's seat specs in `seats.routing[task]` (#3958), excludes exhausted,
 * reserved Claude, and 5-hour tight/exhausted accounts, and ranks eligible candidates by
 * quota state (`surplus > normal > tight > no quota data > unknown`), running workers per account,
 * and weekly pace (#3972).
 */
export function selectSeatRoute(task: RoutingClass, seats: SeatsConfigV1, quota: SeatAccountQuotas, allow: (seat: SeatConfigV1) => boolean = () => true,
  modelBlock: SeatModelCheck = (_id, seat) => unavailablePiSeat(seat, seats.routing), overrides?: SeatOverridesV1, fallback?: SeatPoolFallback,
  runningWorkers?: RunningWorkersByAccount): SeatRouteV1 {
  const ids = seats.routing[task];
  const candidates = ids.flatMap((id, index) => {
    const configured = effectiveSeatConfig(id, seats, quota, overrides);
    if (configured === null) return [];
    const frontendAllowed = (seat: SeatConfigV1) => task !== 'frontend' || frontendSeatModelFamily(seat) !== null;
    const blocked = modelBlock(id, configured);
    const replacement = blocked === null ? undefined
      : fallback?.(id, configured, seat => allow(seat) && isRoutingClassSubstitutionEligible(task, seat) && workerQuotaEligible(id, seat, quota));
    const seat = replacement ?? configured;
    if (!allow(seat)) return [];
    const blockReason = replacement !== undefined ? null : overrides?.[id] === undefined && !frontendAllowed(seat)
      ? 'model is not eligible for frontend routing' : blocked;
    const excluded = workerExcludedReason(id, seat, quota, blockReason);
    const substitution = replacement === undefined ? undefined : seatSubstitution(id, configured, replacement, blocked!);
    return [{ id, seat, excluded, substitution, index }];
  });
  if (candidates.length === 0) return { id: null, line: `route ${task}: none (no seat in the route may take this task)` };
  const available = candidates
    .filter(candidate => candidate.excluded === null)
    .map(candidate => ({ ...candidate, rank: workerRankKey(candidate.id, candidate.seat, quota, runningWorkers ?? {}, candidate.index) }))
    .sort((left, right) => compareWorkerRank(left.rank, right.rank));
  const selected = available[0];
  if (selected === undefined) {
    const reasons = [...new Set(candidates.map(candidate => candidate.excluded!))].join('; ');
    const frontendModels = ['claude', 'neon', 'agy opus'].filter(family =>
      candidates.some(({ seat }) => frontendSeatModelFamily(seat) === family));
    const waiting = task === 'frontend' && frontendModels.length > 0 ? `; frontend waits for ${frontendModels.join(' or ')}` : '';
    return { id: null, line: `route ${task}: none (${reasons}${waiting})` };
  }
  const isOverridden = selected.substitution === undefined && overrides?.[selected.id] !== undefined;
  const suffix = workerSelectedSuffix(selected.id, selected.seat, quota, runningWorkers, isOverridden ? overrides : undefined);
  const skipped = candidates
    .filter(candidate => candidate.excluded !== null)
    .map(candidate => `; skipped ${candidate.id}: ${candidate.excluded}`)
    .join('');
  const { id, seat, substitution } = selected;
  return { id, seat, line: `route ${task}: ${id} (${launchText(id, seat, isOverridden ? overrides : undefined)}${suffix})${skipped}`,
    ...(substitution === undefined ? {} : { substitution }) };
}

/**
 * A review seat waits while its account is exhausted and it is not on credits, while Claude is
 * reserved, or while the owner lists its Pi provider as unavailable.
 */
export function seatRoutingBlocked(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas, routing: SeatRoutingV1): boolean {
  const account = seatAccount(seat);
  return unavailablePiSeat(seat, routing) !== null
    || account !== null && (
      seatState(id, seat, quota) === 'exhausted'
      || account === 'claude' && claudeReserved(quota)
    );
}

const accountSuffix = (id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): string => {
  const text = accountText(id, seat, quota);
  if (text !== null) return `; ${text}`;
  return overrides?.[id] !== undefined ? '; quota untracked' : '';
};

/**
 * The effective gatekeeper (#2253): the one source of the gatekeeper route line, of `seats argv gatekeeper` and of the review plan.
 * The gatekeeper-fallback seat takes over only while the gatekeeper account is exhausted; a tight, unknown or reserved gatekeeper keeps its own rule.
 */
export function effectiveGatekeeper(seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatRouteV1 {
  const gatekeeper = effectiveSeatConfig('gatekeeper', seats, quota, overrides);
  if (!seatRoutingBlocked('gatekeeper', gatekeeper, quota, seats.routing)) {
    return { id: 'gatekeeper', seat: gatekeeper, line: `gatekeeper: gatekeeper (${launchText('gatekeeper', gatekeeper, overrides)}${accountSuffix('gatekeeper', gatekeeper, quota, overrides)})` };
  }
  const cause = blockText('gatekeeper', gatekeeper, quota, seats.routing);
  const fallback = effectiveSeatConfig('gatekeeper-fallback', seats, quota, overrides);
  const account = seatAccount(gatekeeper);
  if (fallback === null || account === null || quota[account].state !== 'exhausted') return { id: null, line: `gatekeeper: none (${cause})` };
  if (seatRoutingBlocked('gatekeeper-fallback', fallback, quota, seats.routing)) {
    return { id: null, line: `gatekeeper: none (${cause}; gatekeeper-fallback: ${blockText('gatekeeper-fallback', fallback, quota, seats.routing)})` };
  }
  return { id: 'gatekeeper-fallback', seat: fallback,
    line: `gatekeeper: gatekeeper-fallback (${launchText('gatekeeper-fallback', fallback, overrides)}${accountSuffix('gatekeeper-fallback', fallback, quota, overrides)}; gatekeeper: ${cause})` };
}

/** The route of a review seat that has no fallback. */
export function reviewSeatRoute(id: 'gatekeeper-light' | 'reviewer', seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1, enabledRuntimes?: readonly string[]): SeatRouteV1 {
  const seat = effectiveSeatConfig(id, seats, quota, overrides);
  if (enabledRuntimes !== undefined && !enabledRuntimes.includes(seatHostId(seat.runtime))) {
    return { id: null, line: `${id}: none (${seatHostId(seat.runtime)} is disabled in Hosts)` };
  }
  return seatRoutingBlocked(id, seat, quota, seats.routing)
    ? { id: null, line: `${id}: none (${blockText(id, seat, quota, seats.routing)})` }
    : { id, seat, line: `${id}: ${id} (${launchText(id, seat, overrides)}${accountSuffix(id, seat, quota, overrides)})` };
}

const EXPLORER_FIELD = 'seats.routing.low_quota_explorer.model';

/** Worker routes rank by quota state, pace and running workers (#3972); the saving threshold reserves Claude. */
export function formatSeatRoutes(
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
  overrides?: SeatOverridesV1,
  enabledRuntimes?: readonly string[],
  runningWorkers?: RunningWorkersByAccount,
  unavailableDefaults?: UnavailableDefaultSeats,
): string {
  const reserved = claudeReserved(quota);
  const unavailable = (id: SeatId): string | null => unavailableDefaultSeatReason(id, unavailableDefaults, overrides);
  const routeBlock: SeatModelCheck = (id, seat) =>
    unavailable(id) ?? disabledAgySeat(seat, enabledRuntimes) ?? unavailablePiSeat(seat, seats.routing);
  const lines: string[] = ROUTING_CLASSES.map(task => selectSeatRoute(task, seats, quota, undefined, routeBlock, overrides, undefined, runningWorkers).line);
  lines.push(reserved
    ? `explorer: ${modelText(EXPLORER_FIELD, seats.routing.low_quota_explorer)} (claude ${quota.claude.state === 'exhausted' ? 'exhausted' : quota.claude.mode}; pass model ${shownModel(EXPLORER_FIELD, seats.routing.low_quota_explorer.model)} when you call the explorer)`
    : 'explorer: default');
  const gatekeeperUnavailable = unavailable('gatekeeper');
  lines.push(gatekeeperUnavailable === null
    ? effectiveGatekeeper(seats, quota, overrides).line
    : `gatekeeper: none (${gatekeeperUnavailable})`);
  const gatekeeperLightUnavailable = unavailable('gatekeeper-light');
  lines.push(gatekeeperLightUnavailable === null
    ? reviewSeatRoute('gatekeeper-light', seats, quota, overrides, enabledRuntimes).line
    : `gatekeeper-light: none (${gatekeeperLightUnavailable})`);
  const reviewerUnavailable = unavailable('reviewer');
  lines.push(reviewerUnavailable === null
    ? reviewSeatRoute('reviewer', seats, quota, overrides).line
    : `reviewer: none (${reviewerUnavailable})`);
  const advisor = effectiveSeatConfig('advisor', seats, quota, overrides);
  const advisorQuota = (isAgyAccount(seatAccount(advisor)) || overrides?.advisor !== undefined) ? accountSuffix('advisor', advisor, quota, overrides) : '';
  const advisorBlock = unavailable('advisor')
    ?? disabledAgySeat(advisor, enabledRuntimes)
    ?? unavailablePiSeat(advisor, seats.routing);
  lines.push(advisorBlock === null ? `advisor: advisor (${launchText('advisor', advisor, overrides)}${advisorQuota})` : `advisor: none (${advisorBlock})`);
  return lines.join('\n');
}
