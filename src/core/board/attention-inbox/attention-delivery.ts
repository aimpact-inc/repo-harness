import { BOARD_PRIORITY_ORDER, type BoardAttentionRoute, type BoardAttentionV1, type BoardRuleId } from '../attention';
import type { BoardHostPortsV1, BoardV1 } from '../board-contract';
import { isReviewSeat, isWorkerSeat } from '../seats-settings';

/**
 * The delivery plan of the resident attention watcher (#1509). It is a pure
 * function of one board, its attention result and the advisor wakes of the
 * last 24 hours. The watcher is a program, not a seat: it sends findings to
 * the seat terminals and never decides for them.
 */
const MINUTE = 60_000;
/** The window while a worker or review seat terminal is live. */
export const WINDOW_WITH_WORKERS_MS = 15 * MINUTE;
/** The window while no worker or review seat terminal is live. */
export const WINDOW_WITHOUT_WORKERS_MS = 60 * MINUTE;
/** Minimum cooldown before a persistent P0/P1 finding re-reminds on the same route. */
export const RENUDGE_INTERVAL_MS = 30 * MINUTE;
/** Maximum total sends (initial send plus re-reminders) per persistent P0/P1 finding per terminal slot. */
export const MAX_SENDS_PER_FINDING = 3;
/** The advisor seat wakes at most once per window, and at most this many times in a rolling 24 hours. */
export const ADVISOR_WAKES_PER_DAY = 8;
export const ADVISOR_CAP_SPAN_MS = 24 * 60 * MINUTE;

/** `now`: idle or done. `after_wait`: blocked, so `hc wait` first. `window_end`: working, error or no status. */
export type AttentionDeliveryTiming = 'now' | 'after_wait' | 'window_end';

export interface AttentionDeliveryV1 {
  readonly route: BoardAttentionRoute;
  readonly terminal: string;
  readonly timing: AttentionDeliveryTiming;
  readonly rules: readonly string[];
  /** The finding keys that the text carries (`attentionFindingKey`). */
  readonly keys: readonly string[];
  readonly text: string;
}

type BoardFinding = BoardAttentionV1['findings'][number];

/**
 * A finding is the same finding while its rule and its subjects stay. The
 * message is not in the key: it holds the minutes, which change each window.
 * Comments join the key only when the finding names some, so the key of a
 * finding with no comments, and the sent state that holds it, stay valid.
 */
export function attentionFindingKey(finding: BoardFinding): string {
  const subjects = [finding.rule, finding.issues, finding.pull_requests, finding.terminals];
  return JSON.stringify(finding.comments.length === 0 ? subjects : [...subjects, finding.comments]);
}

export type AttentionSentEntryV1 = { readonly count: number; readonly last_sent_ms: number };

/**
 * The finding send counts and last send timestamps that each seat terminal of
 * a route got in `sent` deliveries, by `attentionSentSlot`. The watcher keeps
 * it in its process between windows: a new watcher sends each open finding
 * once, and persistent P0/P1 findings re-remind up to `MAX_SENDS_PER_FINDING`
 * times after `RENUDGE_INTERVAL_MS`.
 */
export type AttentionSentV1 = ReadonlyMap<string, ReadonlyMap<string, AttentionSentEntryV1>>;

export const attentionSentSlot = (route: BoardAttentionRoute, terminal: string): string => `${route} ${terminal}`;

/** A route with findings that gets no send in this window, and why: the advisor daily cap, the renudge cap, no live seat terminal, or the board's execution reason. */
export interface AttentionSkipV1 {
  readonly route: BoardAttentionRoute;
  readonly reason: string;
}

export interface AttentionDeliveryPlanV1 {
  readonly window_ms: number;
  readonly deliveries: readonly AttentionDeliveryV1[];
  readonly skipped: readonly AttentionSkipV1[];
}

export function liveSeatTerminals(board: BoardV1, seat: string) {
  if (board.execution.status !== 'observed') return [];
  return board.execution.terminals.filter(terminal => terminal.seat_status === 'observed' && terminal.seat === seat && terminal.state === 'live');
}

/** One active worker assignment with a pane address, as the mailbox service reads it. */
export interface WorkerThreadRowV1 {
  readonly hc_address: string;
  readonly thread_id: string;
}

/**
 * The mailbox thread of the worker that `board` shows at `address`, or null without proof of one. `rows` must be older
 * than the board: a pane that another thread took over in between then disagrees at the send. The labels hold no
 * qualifier, so they check the issue or the pull request of the row and never supply the thread.
 */
export function observedWorkerThread(board: BoardV1, rows: readonly WorkerThreadRowV1[], address: string): string | null {
  if (board.execution.status !== 'observed') return null;
  const seat = board.execution.terminals.find(terminal => terminal.address === address && terminal.state === 'live');
  const [row, ...others] = rows.filter(entry => entry.hc_address === address);
  if (seat?.seat_status !== 'observed' || !isWorkerSeat(seat.seat) || row === undefined || others.length > 0) return null;
  const { thread_id } = row;
  const agrees = seat.issue !== null
    ? thread_id === `issue:${seat.issue}` || thread_id.startsWith(`issue:${seat.issue}:`)
    : seat.pr !== null && thread_id === `pr:${seat.pr}`;
  return agrees ? thread_id : null;
}

export function attentionWindowMs(board: BoardV1): number {
  const live = board.execution.status === 'observed'
    && board.execution.terminals.some(terminal =>
      terminal.seat_status === 'observed' && terminal.state === 'live'
      && (isWorkerSeat(terminal.seat) || isReviewSeat(terminal.seat)));
  return live ? WINDOW_WITH_WORKERS_MS : WINDOW_WITHOUT_WORKERS_MS;
}

export function deliveryTiming(status: string | null): AttentionDeliveryTiming {
  if (status === 'idle' || status === 'done') return 'now';
  if (status === 'blocked') return 'after_wait';
  return 'window_end';
}

/**
 * One line: `hc send` pastes the text and presses Enter once. Each entry
 * reads `<priority> <rule>: <message>`, highest priority first; entries of one
 * priority keep the order of `evaluateBoardAttention`. The seat reads the
 * priority of the entry, so the skill text needs no copy of the rule table.
 */
function deliveryText(parent: number, findings: readonly BoardFinding[]): string {
  const rank = (finding: BoardFinding): number => BOARD_PRIORITY_ORDER.indexOf(finding.priority);
  const ordered = [...findings].sort((left, right) => rank(left) - rank(right));
  return `[rh-attention] #${parent} ${ordered.map(finding => `${finding.priority} ${finding.rule}: ${finding.message}`).join('; ')}`;
}

export const RENUDGE_CAP_ESCALATION_PREFIX = 'renudge_cap_escalated:';

/** One-shot escalation key recorded on the opposite stage seat once a finding hits `renudge_cap`. */
export function attentionEscalationKey(findingKey: string): string {
  return `${RENUDGE_CAP_ESCALATION_PREFIX}${findingKey}`;
}

/** Underlying finding key for both normal and escalated entries so retention prunes both when the finding clears. */
export function attentionBaseFindingKey(key: string): string {
  return key.startsWith(RENUDGE_CAP_ESCALATION_PREFIX) ? key.slice(RENUDGE_CAP_ESCALATION_PREFIX.length) : key;
}

const OPPOSITE_ROUTE: Readonly<Record<BoardAttentionRoute, BoardAttentionRoute>> = {
  orchestrator: 'advisor',
  advisor: 'orchestrator',
};

const AUTOPILOT_RENUDGE_RULES: ReadonlySet<BoardRuleId> = new Set(['A11', 'A14', 'A18', 'A20']);
const AUTOPILOT_CAP_EXEMPT_ADVISOR_RULES: ReadonlySet<BoardRuleId> = new Set(['R8', 'R9']);

function isRenudgeEligible(finding: BoardFinding, autopilotActive: boolean): boolean {
  return finding.priority === 'P0' || finding.priority === 'P1'
    || (autopilotActive && AUTOPILOT_RENUDGE_RULES.has(finding.rule));
}

function isAdvisorDailyCapExempt(finding: BoardFinding, autopilotActive: boolean): boolean {
  return finding.priority === 'P0' || finding.priority === 'P1'
    || (autopilotActive && AUTOPILOT_CAP_EXEMPT_ADVISOR_RULES.has(finding.rule));
}

function isDeliveryEligible(finding: BoardFinding, entry: AttentionSentEntryV1 | undefined, nowMs: number, autopilotActive: boolean): boolean {
  if (entry === undefined) return true;
  return isRenudgeEligible(finding, autopilotActive) && entry.count < MAX_SENDS_PER_FINDING && nowMs - entry.last_sent_ms >= RENUDGE_INTERVAL_MS;
}

function isFindingCappedAndDue(finding: BoardFinding, entry: AttentionSentEntryV1 | undefined, nowMs: number, autopilotActive: boolean): boolean {
  return isRenudgeEligible(finding, autopilotActive) && entry !== undefined && entry.count >= MAX_SENDS_PER_FINDING && nowMs - entry.last_sent_ms >= RENUDGE_INTERVAL_MS;
}

function hasBeenEscalated(sent: AttentionSentV1, findingKey: string): boolean {
  const escKey = attentionEscalationKey(findingKey);
  for (const entries of sent.values()) {
    if (entries.has(escKey)) return true;
  }
  return false;
}

function escalationDeliveryText(parent: number, fromRoute: BoardAttentionRoute, findings: readonly BoardFinding[]): string {
  const rank = (finding: BoardFinding): number => BOARD_PRIORITY_ORDER.indexOf(finding.priority);
  const ordered = [...findings].sort((left, right) => rank(left) - rank(right));
  const detail = ordered.map(finding => `${finding.priority} ${finding.rule}: ${finding.message}`).join('; ');
  return `[rh-attention] P1 renudge-cap-escalated #${parent} (${fromRoute} hit ${MAX_SENDS_PER_FINDING} sends): ${detail}`;
}

/**
 * One message per live seat terminal of each route that has eligible findings.
 * P2 and P3 findings send once per terminal slot (except A11/A14/A18/A20 while
 * auto-pilot is active); renudge-eligible findings re-remind up to
 * `MAX_SENDS_PER_FINDING` after `RENUDGE_INTERVAL_MS`. When a finding hits
 * `renudge_cap` on a live stage seat and has not already escalated, it
 * escalates once to the opposite stage seat (`orchestrator` <-> `advisor`)
 * with `[rh-attention] P1 renudge-cap-escalated` (never oscillating back).
 * P0/P1 findings on `advisor` and auto-pilot `R8`/`R9` wakes bypass
 * `ADVISOR_WAKES_PER_DAY`.
 */
export function planAttentionDeliveries(
  board: BoardV1,
  attention: BoardAttentionV1,
  advisorWakesLastDay: number,
  sent: AttentionSentV1 = new Map(),
  nowMs: number = Date.parse(board.observed_at),
): AttentionDeliveryPlanV1 {
  const deliveries: AttentionDeliveryV1[] = [];
  const skipped: AttentionSkipV1[] = [];
  const autopilotActive = board.autopilot !== undefined;
  const advisorCapped = advisorWakesLastDay >= ADVISOR_WAKES_PER_DAY;

  for (const route of ['orchestrator', 'advisor'] as const) {
    const findings = attention.findings.filter(finding => finding.route === route);
    if (findings.length === 0) continue;
    const terminals = liveSeatTerminals(board, route);
    const pendingRaw = terminals.map((terminal) => {
      const slotSent = sent.get(attentionSentSlot(route, terminal.address));
      return {
        terminal,
        findings: findings.filter(finding => isDeliveryEligible(finding, slotSent?.get(attentionFindingKey(finding)), nowMs, autopilotActive)),
      };
    }).filter(entry => entry.findings.length > 0);

    let pending = pendingRaw;
    let suppressedByAdvisorCap = false;
    if (route === 'advisor' && advisorCapped) {
      const filtered = pendingRaw.map(entry => ({
        terminal: entry.terminal,
        findings: entry.findings.filter(finding => isAdvisorDailyCapExempt(finding, autopilotActive)),
      }));
      suppressedByAdvisorCap = filtered.some((entry, index) => entry.findings.length < pendingRaw[index]!.findings.length);
      pending = filtered.filter(entry => entry.findings.length > 0);
    }

    const eligibleKeys = new Set(pendingRaw.flatMap(entry => entry.findings.map(attentionFindingKey)));
    const toEscalate: BoardFinding[] = [];
    const seenEscalate = new Set<string>();
    let hasAlreadyEscalatedCapped = false;
    if (board.execution.status === 'observed' && terminals.length > 0) {
      for (const finding of findings) {
        const key = attentionFindingKey(finding);
        if (eligibleKeys.has(key) || seenEscalate.has(key)) continue;
        const cappedHere = terminals.some((terminal) => {
          const slotSent = sent.get(attentionSentSlot(route, terminal.address));
          return isFindingCappedAndDue(finding, slotSent?.get(key), nowMs, autopilotActive);
        });
        if (!cappedHere) continue;
        if (hasBeenEscalated(sent, key)) {
          hasAlreadyEscalatedCapped = true;
        } else {
          seenEscalate.add(key);
          toEscalate.push(finding);
        }
      }
    }

    let escalated = false;
    if (toEscalate.length > 0) {
      const oppositeRoute = OPPOSITE_ROUTE[route];
      const oppositeTerminals = liveSeatTerminals(board, oppositeRoute);
      if (oppositeTerminals.length > 0) {
        const text = escalationDeliveryText(attention.parent, route, toEscalate);
        const keys = toEscalate.map(finding => attentionEscalationKey(attentionFindingKey(finding)));
        for (const terminal of oppositeTerminals) {
          deliveries.push({
            route: oppositeRoute,
            terminal: terminal.address,
            timing: deliveryTiming(terminal.status),
            rules: ['renudge-cap-escalated'],
            keys,
            text,
          });
        }
        escalated = true;
      }
    }

    if (terminals.length === 0) {
      const routePrefix = attentionSentSlot(route, '');
      const slots = [...sent.keys()].filter(slot => slot.startsWith(routePrefix));
      const freshFindings = findings.filter((finding) => {
        const key = attentionFindingKey(finding);
        const entries = slots.map(slot => sent.get(slot)?.get(key)).filter((entry): entry is AttentionSentEntryV1 => entry !== undefined);
        return entries.length === 0 || entries.some(entry => isDeliveryEligible(finding, entry, nowMs, autopilotActive));
      });
      if (freshFindings.length === 0) continue;
      if (route === 'advisor' && advisorCapped) {
        const exemptFresh = freshFindings.filter(finding => isAdvisorDailyCapExempt(finding, autopilotActive));
        if (exemptFresh.length === 0) {
          skipped.push({ route, reason: 'advisor_daily_cap' });
          continue;
        }
      }
      if (board.execution.status === 'unavailable') {
        skipped.push({ route, reason: board.execution.reason });
      } else {
        skipped.push({ route, reason: 'no_seat_terminal' });
      }
      continue;
    }

    if (suppressedByAdvisorCap) skipped.push({ route, reason: 'advisor_daily_cap' });
    if (pending.length === 0) {
      if (!escalated && !suppressedByAdvisorCap && (toEscalate.length > 0 || hasAlreadyEscalatedCapped)) {
        skipped.push({ route, reason: 'renudge_cap' });
      }
      continue;
    }
    for (const entry of pending) {
      deliveries.push({
        route, terminal: entry.terminal.address, timing: deliveryTiming(entry.terminal.status),
        rules: entry.findings.map(finding => finding.rule), keys: entry.findings.map(attentionFindingKey), text: deliveryText(attention.parent, entry.findings),
      });
    }
  }
  return { window_ms: attentionWindowMs(board), deliveries, skipped };
}

/** One attention watcher terminal, as the host reads it from its labels. */
export interface AttentionWatcherV1 {
  readonly address: string;
  readonly state: 'live' | 'finished';
  /** The raw `repo-harness.repository` and `repo-harness.parent` label values; null when the label is absent. */
  readonly repository: string | null;
  readonly parent: string | null;
}

export type AttentionHostFailureV1 = { readonly status: 'failed'; readonly reason: string; readonly detail: string };

/**
 * The terminal host calls of the watcher, as a core contract. The terminal
 * host is a plugin, so only the composition root (`src/cli/index.ts`) passes
 * its implementation in.
 */
export interface AttentionHostPortsV1 {
  /** The terminal that runs this process; `not_watcher` when it does not carry the attention service label. */
  readonly ownTerminal: () => ({ readonly status: 'observed' } & AttentionWatcherV1) | AttentionHostFailureV1;
  /** Watcher terminals, finished ones too; with a scope, only those of one repository id and parent. Reason `hc_missing`: no hc on PATH. */
  readonly watchers: (scope?: { readonly repository: number; readonly parent: number }) =>
    { readonly status: 'observed'; readonly watchers: readonly AttentionWatcherV1[] } | AttentionHostFailureV1;
  /** Start argv in a new watcher terminal of one repository id and parent that outlives the caller. */
  readonly startWatcher: (scope: { readonly repository: number; readonly parent: number }, cwd: string, argv: readonly [string, ...string[]]) =>
    { readonly status: 'started'; readonly address: string } | AttentionHostFailureV1;
  /** `route` is the route that the notice was planned for. The port checks it against the seat at `terminal`; it never derives it from that seat. */
  readonly send: (terminal: string, text: string, route: BoardAttentionRoute) => { readonly status: 'sent' } | AttentionHostFailureV1;
  /** A seat terminal now. `ended`: its program ended. `state`: its status word; null when it never reported one. */
  readonly state: (terminal: string) => { readonly status: 'observed'; readonly ended: boolean; readonly state: string | null } | AttentionHostFailureV1;
  /** Wait at most `seconds` until the terminal stops working. `ended`: its program ended. `state`: its status word when the wait ended. */
  readonly wait: (terminal: string, seconds: number) =>
    { readonly status: 'observed'; readonly ended: boolean; readonly reason: string; readonly state: string | null } | AttentionHostFailureV1;
  /** Optional live seat terminal lookup for this repository (`hc ls` + `hc get`), used when board collection fails repeatedly (#3796). */
  readonly seatTerminals?: BoardHostPortsV1['seatTerminals'];
}

/** One repository advisor timer terminal, as the host reads it from its labels (#3762). */
export interface AdvisorTimerTerminalV1 {
  readonly address: string;
  readonly state: 'live' | 'finished';
  /** The raw `repo-harness.repository` label value; null when the label is absent. */
  readonly repository: string | null;
}

export type AdvisorTimerSendResultV1 =
  | { readonly status: 'sent' }
  | { readonly status: 'unknown'; readonly reason: string; readonly detail: string }
  | AttentionHostFailureV1;

/**
 * The terminal host calls of the repository advisor timer (`rh board advisor-timer`), as a core contract.
 * Only the composition root (`src/cli/index.ts`) passes its hc implementation in.
 */
export interface AdvisorTimerHostPortsV1 {
  /** The terminal that runs this process; `not_advisor_timer` when it does not carry the advisor-timer service label. */
  readonly ownTerminal: () => ({ readonly status: 'observed' } & AdvisorTimerTerminalV1) | AttentionHostFailureV1;
  /** Advisor timer terminals, finished ones too; with `repository`, only those of that repository id. Reason `hc_missing`: no hc on PATH. */
  readonly timers: (repository?: number) =>
    { readonly status: 'observed'; readonly timers: readonly AdvisorTimerTerminalV1[] } | AttentionHostFailureV1;
  /** Repository id strings of live orchestrator seat terminals on this core (read-only). */
  readonly liveOrchestratorRepositories: () =>
    { readonly status: 'observed'; readonly repositories: readonly string[] } | AttentionHostFailureV1;
  /** Start argv in a new advisor-timer terminal of one repository id that outlives the caller. */
  readonly startTimer: (repository: number, cwd: string, argv: readonly [string, ...string[]]) =>
    { readonly status: 'started'; readonly address: string } | AttentionHostFailureV1;
  readonly send: (terminal: string, text: string) => AdvisorTimerSendResultV1;
}
