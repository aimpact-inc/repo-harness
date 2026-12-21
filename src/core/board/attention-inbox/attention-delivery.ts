import { BOARD_PRIORITY_ORDER, type BoardAttentionRoute, type BoardAttentionV1, type BoardRuleId } from '../attention';
import type { BoardHostPortsV1, BoardV1 } from '../board-contract';
import { isReviewSeat, isWorkerSeat } from '../seats-settings';

/**
 * The delivery plan of the resident attention watcher. It is a pure function
 * of one board, its attention result and the owner notices that the repository
 * got before. The watcher is a program, not a seat: it sends findings to the
 * orchestrator or the owner and never decides for them.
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
/** The owner gets at most this many attention notices of one repository in a rolling 24 hours. */
export const OWNER_NOTICES_PER_DAY = 8;
export const OWNER_NOTICE_SPAN_MS = 24 * 60 * MINUTE;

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
/** The owner has no terminal. This slot holds the open findings that an owner notice carried. */
export const OWNER_SENT_SLOT = attentionSentSlot('owner', '');

/** A route with findings that gets no send in this window, and why: the owner daily cap, the renudge cap, no live seat terminal, or the board's execution reason. */
export interface AttentionSkipV1 {
  readonly route: BoardAttentionRoute;
  readonly reason: string;
}

/** The attention notices that the owner got for one repository, over all of its parents. */
export interface OwnerNoticeHistoryV1 {
  /** Notices in the last `OWNER_NOTICE_SPAN_MS`. */
  readonly last_day: number;
  /** The finding keys of every notice. An owner A22 key holds the turn, so it names one stuck episode. */
  readonly keys: ReadonlySet<string>;
}

/** One message to the owner channel for the findings that the orchestrator cannot or does not handle. */
export interface OwnerNoticeV1 {
  readonly findings: readonly BoardFinding[];
  readonly keys: readonly string[];
  readonly text: string;
}

export interface AttentionDeliveryPlanV1 {
  readonly window_ms: number;
  readonly deliveries: readonly AttentionDeliveryV1[];
  readonly owner_notice: OwnerNoticeV1 | null;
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

function findingLines(findings: readonly BoardFinding[]): string {
  const rank = (finding: BoardFinding): number => BOARD_PRIORITY_ORDER.indexOf(finding.priority);
  return [...findings].sort((left, right) => rank(left) - rank(right))
    .map(finding => `${finding.priority} ${finding.rule}: ${finding.message}`).join('; ');
}

/**
 * One line: `hc send` pastes the text and presses Enter once. Each entry
 * reads `<priority> <rule>: <message>`, highest priority first; entries of one
 * priority keep the order of `evaluateBoardAttention`. The seat reads the
 * priority of the entry, so the skill text needs no copy of the rule table.
 */
function deliveryText(parent: number, findings: readonly BoardFinding[]): string {
  return `[rh-attention] #${parent} ${findingLines(findings)}`;
}

const AUTOPILOT_RENUDGE_RULES: ReadonlySet<BoardRuleId> = new Set(['A11', 'A14', 'A18', 'A20']);

function isRenudgeEligible(finding: BoardFinding, autopilotActive: boolean): boolean {
  return finding.priority === 'P0' || finding.priority === 'P1'
    || (autopilotActive && AUTOPILOT_RENUDGE_RULES.has(finding.rule));
}

function isDeliveryEligible(finding: BoardFinding, entry: AttentionSentEntryV1 | undefined, nowMs: number, autopilotActive: boolean): boolean {
  if (entry === undefined) return true;
  return isRenudgeEligible(finding, autopilotActive) && entry.count < MAX_SENDS_PER_FINDING && nowMs - entry.last_sent_ms >= RENUDGE_INTERVAL_MS;
}

function isFindingCappedAndDue(finding: BoardFinding, entry: AttentionSentEntryV1 | undefined, nowMs: number, autopilotActive: boolean): boolean {
  return isRenudgeEligible(finding, autopilotActive) && entry !== undefined && entry.count >= MAX_SENDS_PER_FINDING && nowMs - entry.last_sent_ms >= RENUDGE_INTERVAL_MS;
}

/**
 * The findings for the owner: a stalled orchestrator, and a finding that a live orchestrator got `MAX_SENDS_PER_FINDING`
 * times and that is still open. An open stall covers the second kind, so one stuck orchestrator gives one notice.
 */
function planOwnerNotice(
  board: BoardV1,
  attention: BoardAttentionV1,
  history: OwnerNoticeHistoryV1,
  sent: AttentionSentV1,
  nowMs: number,
): { readonly notice: OwnerNoticeV1 | null; readonly capped: boolean } {
  const carried = sent.get(OWNER_SENT_SLOT);
  const stalled = attention.findings.filter(finding => finding.route === 'owner');
  const slots = liveSeatTerminals(board, 'orchestrator').map(terminal => sent.get(attentionSentSlot('orchestrator', terminal.address)));
  const candidates = stalled.length > 0
    ? stalled.filter(finding => !history.keys.has(attentionFindingKey(finding)))
    : attention.findings.filter(finding => slots.some(slot => isFindingCappedAndDue(finding, slot?.get(attentionFindingKey(finding)), nowMs, board.autopilot !== undefined)));
  const findings = candidates.filter(finding => carried?.has(attentionFindingKey(finding)) !== true);
  if (findings.length === 0) return { notice: null, capped: false };
  if (history.last_day >= OWNER_NOTICES_PER_DAY) return { notice: null, capped: true };
  const reason = stalled.length > 0 ? 'orchestrator-stalled' : `orchestrator-unresponsive after ${MAX_SENDS_PER_FINDING} notices`;
  return {
    notice: {
      findings,
      keys: findings.map(attentionFindingKey),
      text: `[rh-attention] ${reason} (${board.repository} #${attention.parent}): ${findingLines(findings)}`,
    },
    capped: false,
  };
}

/**
 * One message per live orchestrator terminal that has eligible findings, and
 * at most one owner notice. P2 and P3 findings send once per terminal slot
 * (except A11/A14/A18/A20 while auto-pilot is active); renudge-eligible
 * findings re-remind up to `MAX_SENDS_PER_FINDING` after
 * `RENUDGE_INTERVAL_MS`.
 */
export function planAttentionDeliveries(
  board: BoardV1,
  attention: BoardAttentionV1,
  history: OwnerNoticeHistoryV1 = { last_day: 0, keys: new Set() },
  sent: AttentionSentV1 = new Map(),
  nowMs: number = Date.parse(board.observed_at),
): AttentionDeliveryPlanV1 {
  const route = 'orchestrator';
  const deliveries: AttentionDeliveryV1[] = [];
  const skipped: AttentionSkipV1[] = [];
  const autopilotActive = board.autopilot !== undefined;
  const owner = planOwnerNotice(board, attention, history, sent, nowMs);
  if (owner.capped) skipped.push({ route: 'owner', reason: 'owner_daily_cap' });
  const findings = attention.findings.filter(finding => finding.route === route);
  const terminals = liveSeatTerminals(board, route);

  if (terminals.length === 0) {
    const slots = [...sent.keys()].filter(slot => slot.startsWith(attentionSentSlot(route, '')));
    const fresh = findings.some((finding) => {
      const key = attentionFindingKey(finding);
      const entries = slots.map(slot => sent.get(slot)?.get(key)).filter((entry): entry is AttentionSentEntryV1 => entry !== undefined);
      return entries.length === 0 || entries.some(entry => isDeliveryEligible(finding, entry, nowMs, autopilotActive));
    });
    if (fresh) skipped.push({ route, reason: board.execution.status === 'unavailable' ? board.execution.reason : 'no_seat_terminal' });
  }
  for (const terminal of terminals) {
    const slot = sent.get(attentionSentSlot(route, terminal.address));
    const eligible = findings.filter(finding => isDeliveryEligible(finding, slot?.get(attentionFindingKey(finding)), nowMs, autopilotActive));
    if (eligible.length === 0) continue;
    deliveries.push({
      route, terminal: terminal.address, timing: deliveryTiming(terminal.status),
      rules: eligible.map(finding => finding.rule), keys: eligible.map(attentionFindingKey), text: deliveryText(attention.parent, eligible),
    });
  }
  if (deliveries.length === 0 && owner.notice === null && terminals.some(terminal => findings.some(finding =>
    isFindingCappedAndDue(finding, sent.get(attentionSentSlot(route, terminal.address))?.get(attentionFindingKey(finding)), nowMs, autopilotActive)))) {
    skipped.push({ route, reason: 'renudge_cap' });
  }
  return { window_ms: attentionWindowMs(board), deliveries, owner_notice: owner.notice, skipped };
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
  /** Send an orchestrator notice. The port checks that the orchestrator holds `terminal`. */
  readonly send: (terminal: string, text: string) => { readonly status: 'sent' } | AttentionHostFailureV1;
  /** A seat terminal now. `ended`: its program ended. `state`: its status word; null when it never reported one. */
  readonly state: (terminal: string) => { readonly status: 'observed'; readonly ended: boolean; readonly state: string | null } | AttentionHostFailureV1;
  /** Wait at most `seconds` until the terminal stops working. `ended`: its program ended. `state`: its status word when the wait ended. */
  readonly wait: (terminal: string, seconds: number) =>
    { readonly status: 'observed'; readonly ended: boolean; readonly reason: string; readonly state: string | null } | AttentionHostFailureV1;
  /** Optional live seat terminal lookup for this repository (`hc ls` + `hc get`), used when board collection fails repeatedly (#3796). */
  readonly seatTerminals?: BoardHostPortsV1['seatTerminals'];
}
