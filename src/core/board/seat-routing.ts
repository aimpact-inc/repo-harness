import { AGY_QUOTA_ACCOUNTS, weeklyRemainingPercent, type QuotaAccount, type QuotaAccountReport, type QuotaState } from './quota';
import { catalogEntry, catalogSeatAccount } from './model-catalog';
import { SHIPPED_MODEL_IDS } from './recommended-models';
import type { SeatOverridesV1 } from './seat-overrides';
import { ROUTING_CLASSES, SEAT_IDS, isCouncilSeat, isNeonSeat, isReviewSeat, seatHostId, unavailablePiSeat, type CodexCreditMode, type RoutingClass, type SeatConfigV1, type SeatId, type SeatRoutingV1, type SeatsConfigV1 } from './seats-settings';

interface AccountQuota { readonly state: QuotaState; readonly remaining: number | null }
export interface SeatAccountQuotas {
  readonly claude: AccountQuota & { readonly mode: 'hyper' | 'normal' | 'saving' | 'unknown' };
  /** `credits`: the owner's credit mode where it acts now (#2630); `off` unless the account is exhausted and has credits at or above the floor. */
  readonly chatgpt: AccountQuota & { readonly mode: 'normal' | 'unknown'; readonly credits: CodexCreditMode };
  readonly agy_gemini: AccountQuota & { readonly mode: 'normal' | 'saving' | 'unknown' };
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
    return { state: account?.state ?? 'unknown', remaining: weeklyRemainingPercent(account) };
  };
  const claude = quota('claude'), chatgpt = quota('chatgpt'), agyGemini = quota('agy_gemini');
  return {
    claude: { ...claude, mode: claude.remaining === null ? 'unknown' : claude.remaining < routing.claude_saving_below_remaining ? 'saving'
      : claude.remaining >= routing.claude_hyper_at_or_above_remaining ? 'hyper' : 'normal' },
    chatgpt: { ...chatgpt, credits: codexCreditMode(accounts.find(account => account.account === 'chatgpt'), routing),
      mode: chatgpt.remaining === null ? 'unknown' : 'normal' },
    agy_gemini: { ...agyGemini, mode: agyGemini.remaining === null ? 'unknown'
      : agyGemini.remaining < routing.agy_saving_below_remaining ? 'saving' : 'normal' },
    agy_other: quota('agy_other'),
    antigravity_acp: quota('antigravity_acp'),
    gemini_app: quota('gemini_app'),
  };
}

/** `null` is a Codex turn that is no seat, such as the operator cleanup investigation: only `all` covers it. */
export const creditsCover = (id: SeatId | null, quota: SeatAccountQuotas): boolean =>
  quota.chatgpt.credits === 'all' || quota.chatgpt.credits === 'review' && id !== null && isReviewSeat(id);

export const claudeReserved = (quota: SeatAccountQuotas): boolean => quota.claude.mode === 'saving' || quota.claude.state === 'exhausted';
export const agyReserved = (quota: SeatAccountQuotas): boolean => quota.agy_gemini.mode === 'saving' || quota.agy_gemini.state === 'exhausted';

const AGY_ADVISOR_HYPER_MIN_REMAINING = 50;
const CONTROL_MODELS = {
  claude: { model: 'opus', effort: 'high' },
  nativeAgy: { ...catalogEntry('neon', 'native'), effort: null },
} as const;

export function seatAccount(seat: Pick<SeatConfigV1, 'runtime' | 'model'>): QuotaAccount | null {
  return catalogSeatAccount(seat);
}

function isAgyAccount(account: QuotaAccount | null): boolean {
  return account === 'agy_gemini' || account === 'agy_other';
}

export function hasAgySeat(seats: SeatsConfigV1): boolean {
  return SEAT_IDS.some(id => {
    const seat = seats[id];
    return seat !== null && isAgyAccount(seatAccount(seat));
  });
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
export function effectiveSeatConfig<Id extends SeatId>(id: Id, seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatsConfigV1[Id];
export function effectiveSeatConfig(id: SeatId, seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): SeatConfigV1 | null {
  const configured = seats[id];
  if (configured === null || isCouncilSeat(id) || overrides?.[id] !== undefined) return configured;
  const seat = configured.runtime === 'claude' && quota.claude.mode === 'saving' ? { ...configured, advisor_model: null } : configured;
  if (seat.runtime === 'claude') {
    const reserved = claudeReserved(quota);
    if (id === 'orchestrator' ? reserved : id === 'advisor' && (reserved || quota.claude.mode !== 'hyper')) {
      return { ...seat, ...CONTROL_MODELS.claude };
    }
  } else if (id === 'advisor' && seat.runtime === 'agy' && seat.model?.startsWith('gemini-4-carbon')) {
    const remaining = quota.agy_gemini.remaining;
    if (remaining === null || remaining < AGY_ADVISOR_HYPER_MIN_REMAINING) return { ...seat, ...CONTROL_MODELS.nativeAgy };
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
  const base = `${seat.runtime} ${modelText(`seats.${id}.model`, seat)}`;
  return overrides?.[id] === undefined ? base : `${base}; owner override`;
};

function accountText(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas): string | null {
  const account = seatAccount(seat);
  const credits = seatOnCredits(id, seat, quota) ? ', on credits' : '';
  const reserved = account === 'claude' && claudeReserved(quota)
    ? ', reserved for advisor and orchestrator'
    : account === 'agy_gemini' && id !== 'advisor' && !isCouncilSeat(id) && agyReserved(quota)
      ? ', reserved for advisor'
      : '';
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
  const lines = [
    `claude mode: ${quota.claude.mode} (${weekly(quota.claude)}${bounds})`,
    `codex mode: ${quota.chatgpt.mode} (${weekly(quota.chatgpt)})`,
  ];
  if (hasAgySeat(seats)) {
    for (const account of AGY_QUOTA_ACCOUNTS) lines.push(`${account} weekly: ${weekly(quota[account])}`);
  }
  return lines.join('\n');
}

export type SeatRouteV1 =
  | { readonly id: SeatId; readonly seat: SeatConfigV1; readonly line: string }
  | { readonly id: null; readonly line: string };

export type SeatModelCheck = (id: SeatId, seat: SeatConfigV1) => string | null;

/**
 * The seat for one task class: the one source of the `route` line and of dispatch.
 * Evaluates configured route chains strictly left-to-right after filtering reserved or exhausted accounts (ADR-0006 §2).
 */
export function selectSeatRoute(task: RoutingClass, seats: SeatsConfigV1, quota: SeatAccountQuotas, allow: (seat: SeatConfigV1) => boolean = () => true,
  modelBlock: SeatModelCheck = (_id, seat) => unavailablePiSeat(seat, seats.routing), overrides?: SeatOverridesV1): SeatRouteV1 {
  const reservedClaude = claudeReserved(quota);
  const reservedAgy = agyReserved(quota);
  const ids = seats.routing[task];
  const hasClaude = ids.some(id => seats[id]!.runtime === 'claude');
  const hasNeon = ids.some(id => isNeonSeat(seats[id]!));
  const candidates = ids
    .map(id => ({ id, seat: effectiveSeatConfig(id, seats, quota, overrides)! })).filter(({ seat }) => allow(seat))
    .map(candidate => ({ ...candidate, modelBlock: modelBlock(candidate.id, candidate.seat) }));
  if (candidates.length === 0) return { id: null, line: `route ${task}: none (no seat in the route may take this task)` };
  const isAvailable = ({ id, seat, modelBlock }: typeof candidates[number]) => {
    const account = seatAccount(seat);
    return modelBlock === null
      && seatState(id, seat, quota) !== 'exhausted'
      && !(account === 'claude' && reservedClaude)
      && !(account === 'agy_gemini' && reservedAgy);
  };
  const available = candidates.filter(isAvailable);
  const reason = ({ id, seat, modelBlock }: typeof candidates[number]) => modelBlock ?? accountText(id, seat, quota);
  const selected = available.find(({ id, seat }) => seatState(id, seat, quota) !== 'unknown')
    ?? available.find(({ id, seat }) => seatState(id, seat, quota) === 'unknown');
  if (selected === undefined) {
    const reasons = [...new Set(candidates.map(reason))].join('; ');
    const waitingFor = hasNeon ? (hasClaude ? 'claude or neon' : 'neon') : (hasClaude ? 'claude' : 'configured frontend seats');
    return { id: null, line: `route ${task}: none (${reasons}${task === 'frontend' ? `; frontend waits for ${waitingFor}` : ''})` };
  }
  const selectedState = seatState(selected.id, selected.seat, quota);
  const isOverridden = overrides?.[selected.id] !== undefined;
  const showAccount = isOverridden || isAgyAccount(seatAccount(selected.seat)) || selectedState === 'unknown' || selectedState === 'tight';
  const warning = showAccount ? accountSuffix(selected.id, selected.seat, quota, overrides) : '';
  const skipped = candidates.slice(0, candidates.indexOf(selected)).map(candidate => `; skipped ${candidate.id}: ${reason(candidate)}`).join('');
  return { id: selected.id, seat: selected.seat, line: `route ${task}: ${selected.id} (${launchText(selected.id, selected.seat, overrides)}${warning})${skipped}` };
}

/**
 * A review seat waits while its account is exhausted and it is not on credits, while Claude or Google Ultra is
 * reserved, or while the owner lists its Pi provider as unavailable.
 */
function reviewSeatBlocked(id: SeatId, seat: SeatConfigV1, quota: SeatAccountQuotas, routing: SeatRoutingV1): boolean {
  const account = seatAccount(seat);
  return unavailablePiSeat(seat, routing) !== null
    || account !== null && (
      seatState(id, seat, quota) === 'exhausted'
      || account === 'claude' && claudeReserved(quota)
      || account === 'agy_gemini' && agyReserved(quota)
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
  if (!reviewSeatBlocked('gatekeeper', gatekeeper, quota, seats.routing)) {
    return { id: 'gatekeeper', seat: gatekeeper, line: `gatekeeper: gatekeeper (${launchText('gatekeeper', gatekeeper, overrides)}${accountSuffix('gatekeeper', gatekeeper, quota, overrides)})` };
  }
  const cause = blockText('gatekeeper', gatekeeper, quota, seats.routing);
  const fallback = effectiveSeatConfig('gatekeeper-fallback', seats, quota, overrides);
  const account = seatAccount(gatekeeper);
  if (fallback === null || account === null || quota[account].state !== 'exhausted') return { id: null, line: `gatekeeper: none (${cause})` };
  if (reviewSeatBlocked('gatekeeper-fallback', fallback, quota, seats.routing)) {
    return { id: null, line: `gatekeeper: none (${cause}; gatekeeper-fallback: ${blockText('gatekeeper-fallback', fallback, quota, seats.routing)})` };
  }
  return { id: 'gatekeeper-fallback', seat: fallback,
    line: `gatekeeper: gatekeeper-fallback (${launchText('gatekeeper-fallback', fallback, overrides)}${accountSuffix('gatekeeper-fallback', fallback, quota, overrides)}; gatekeeper: ${cause})` };
}

/** The route line of a review seat that has no fallback. */
function reviewSeatLine(id: 'reviewer', seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1): string {
  const seat = effectiveSeatConfig(id, seats, quota, overrides);
  return reviewSeatBlocked(id, seat, quota, seats.routing)
    ? `${id}: none (${blockText(id, seat, quota, seats.routing)})`
    : `${id}: ${id} (${launchText(id, seat, overrides)}${accountSuffix(id, seat, quota, overrides)})`;
}

const EXPLORER_FIELD = 'seats.routing.low_quota_explorer.model';

/** The saving threshold reserves Claude and Google Ultra; pace-based tight is only a display state. */
export function formatSeatRoutes(seats: SeatsConfigV1, quota: SeatAccountQuotas, overrides?: SeatOverridesV1, enabledRuntimes?: readonly string[]): string {
  const reserved = claudeReserved(quota);
  const routeBlock: SeatModelCheck = (_id, seat) => disabledAgySeat(seat, enabledRuntimes) ?? unavailablePiSeat(seat, seats.routing);
  const lines: string[] = ROUTING_CLASSES.map(task => selectSeatRoute(task, seats, quota, undefined, routeBlock, overrides).line);
  lines.push(reserved
    ? `explorer: ${modelText(EXPLORER_FIELD, seats.routing.low_quota_explorer)} (claude ${quota.claude.state === 'exhausted' ? 'exhausted' : quota.claude.mode}; pass model ${shownModel(EXPLORER_FIELD, seats.routing.low_quota_explorer.model)} when you call the explorer)`
    : 'explorer: default');
  lines.push(effectiveGatekeeper(seats, quota, overrides).line);
  lines.push(reviewSeatLine('reviewer', seats, quota, overrides));
  const advisor = effectiveSeatConfig('advisor', seats, quota, overrides);
  const agyAdvisor = isAgyAccount(seatAccount(advisor));
  const advisorQuota = (agyAdvisor || overrides?.advisor !== undefined) ? accountSuffix('advisor', advisor, quota, overrides) : '';
  const advisorBlock = disabledAgySeat(advisor, enabledRuntimes)
    ?? unavailablePiSeat(advisor, seats.routing)
    ?? (agyAdvisor && seatState('advisor', advisor, quota) === 'exhausted' ? accountText('advisor', advisor, quota) : null);
  lines.push(advisorBlock === null ? `advisor: advisor (${launchText('advisor', advisor, overrides)}${advisorQuota})` : `advisor: none (${advisorBlock})`);
  return lines.join('\n');
}
