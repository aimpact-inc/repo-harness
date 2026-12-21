import { NOTIFY_CHANNELS, type NotifyChannel } from '../../decision/notify-relay-record';
import { isRecord } from '../../evidence/is-record';
import { sha256Hex } from '../../evidence/sha256';
import type { BoardFindingV1 } from '../attention';
import type { OwnerNoticeV1 } from './attention-delivery';
import { isAutopilotParkCategory, type AutopilotParkCategory } from '../autopilot';
import type { BoardItemV1, BoardV1 } from '../board-contract';
import { pathHighHits } from '../acceptance-gate/hazards';
import { autopilotParkRequirements, holdRecordMatchesIssues, readMergeHold, type BoardMergeHoldRecordV1, type BoardMergeHoldV1, type MergeHoldRepositoryContextV1 } from '../merge-hold';
import {
  BoardSourceError,
  DECISION_HEADER,
  commentId,
  field,
  parseDecisionComment,
  protocolComments,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from '../source';

/**
 * Pure owner inbox projection, digest scheduler, and human-channel immediate-push policy (#3819).
 * GitHub Board state stays the single source of truth: fields are read from protocol comments without
 * synthesizing defaults or deadlines, and a GitHub comment reply never starts an action.
 */
export const OWNER_INBOX_PROTOCOL = 1 as const;
export const OWNER_INBOX_KIND = 'repo-harness.owner-inbox' as const;
export const OWNER_DIGEST_STATE_PROTOCOL = 1 as const;
export const OWNER_DIGEST_STATE_RELATIVE_PATH = 'repo-harness/owner-digest-state.json' as const;
export const OWNER_DIGEST_LOCK_RELATIVE_PATH = `${OWNER_DIGEST_STATE_RELATIVE_PATH}.lock` as const;
export const DEFAULT_OWNER_DIGEST_TIMES = Object.freeze(['09:00', '18:00'] as const);
export const OWNER_DIGEST_TIMES_ENV_KEY = 'REPO_HARNESS_OWNER_DIGEST_TIMES' as const;

export const OWNER_DIGEST_EVENT_KIND = 'owner.digest' as const;
export const MERGE_OUTCOME_UNKNOWN_EVENT_KIND = 'merge.outcome_unknown' as const;
export const ATTENTION_FINDING_EVENT_KIND = 'attention.finding' as const;

export const DISCORD_MAX_CONTENT_CHARS = 2000;
export const TELEGRAM_MAX_TEXT_CHARS = 4096;

export const RELEASE_SET_GO_HEADER = 'repo-harness release set go' as const;
export { DECISION_HEADER };

export type OwnerInboxErrorCode =
  | 'owner_inbox_invalid_option'
  | 'owner_inbox_invalid_state'
  | 'owner_inbox_store_failed'
  | 'owner_inbox_read_failed';

export class OwnerInboxError extends Error {
  constructor(readonly code: OwnerInboxErrorCode, message: string) {
    super(message);
    this.name = 'OwnerInboxError';
  }
}

export type OwnerInboxCategory =
  | AutopilotParkCategory
  | 'blocking_hold'
  | 'release_set_go';

export type OwnerInboxTargetKind = 'parent' | 'issue' | 'pull_request';

export interface OwnerInboxItemV1 {
  readonly parent: number;
  readonly target_kind: OwnerInboxTargetKind;
  readonly target_number: number;
  readonly category: OwnerInboxCategory;
  readonly question: string;
  readonly recommendation: string | null;
  readonly default_action: string | null;
  readonly deadline: string | null;
  readonly url: string;
  readonly created_at: string;
}

export interface OwnerInboxV1 {
  readonly protocol: typeof OWNER_INBOX_PROTOCOL;
  readonly kind: typeof OWNER_INBOX_KIND;
  readonly observed_at: string;
  readonly repository: string;
  readonly parents: readonly number[];
  readonly items: readonly OwnerInboxItemV1[];
}

export interface OwnerInboxBoardInputV1 {
  readonly board: BoardV1;
  /** Optional thread comment pages keyed by GitHub issue/PR number (parent, sub-issues, open PRs). */
  readonly comments?: ReadonlyMap<number, BoardCommentPageV1>;
}

export interface OwnerInboxProjectInputV1 {
  readonly observed_at: string;
  readonly repository: string;
  readonly boards: readonly OwnerInboxBoardInputV1[];
}

export interface OwnerInboxCommentFieldsV1 {
  readonly question: string | null;
  readonly recommendation: string | null;
  readonly default_action: string | null;
  readonly deadline: string | null;
}

export interface ReleaseSetGoCommentFieldsV1 {
  readonly reason: string;
  readonly recommendation?: string | null;
  readonly deadline?: string | null;
  readonly after?: string | null;
}

export interface OwnerDigestPendingSlotV1 {
  readonly slot: string;
  readonly sent_channels: readonly NotifyChannel[];
  readonly sent_chunks?: Readonly<Partial<Record<NotifyChannel, number>>>;
  /** SHA-256 hex digest of the exact outbound text for which `sent_chunks` cursors were recorded. */
  readonly content_sha256?: string;
  /** Non-secret SHA-256 destination fingerprints for completed channels and partial chunk cursors. */
  readonly channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  /** SHA-256 fingerprints of the rendered chunk sequence per channel in `sent_chunks`. */
  readonly chunk_sequence_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

export interface OwnerDigestStateV1 {
  readonly protocol: typeof OWNER_DIGEST_STATE_PROTOCOL;
  readonly last_sent_slot: string | null;
  readonly last_sent_at: string | null;
  readonly pending_slot?: OwnerDigestPendingSlotV1 | null;
}

export type HumanChannelNotifyInputV1 =
  | {
      readonly kind: typeof ATTENTION_FINDING_EVENT_KIND;
      readonly priority: 'P0' | 'P1' | 'P2' | 'P3';
      readonly is_new: boolean;
      readonly touches_i1_or_i2?: boolean;
      /** The finding needs the owner because the orchestrator cannot or does not handle it. */
      readonly owner_notice?: boolean;
    }
  | {
      readonly kind: typeof MERGE_OUTCOME_UNKNOWN_EVENT_KIND;
    }
  | {
      readonly kind: 'agent.blocked';
      readonly blocked_kind: string | null;
      readonly owner_park_category?: AutopilotParkCategory | null;
      readonly touches_i1_or_i2?: boolean;
    }
  | {
      readonly kind: typeof OWNER_DIGEST_EVENT_KIND;
      readonly item_count: number;
    };

export interface BlockedBoardContextV1 {
  readonly owner_park_category: AutopilotParkCategory | null;
  readonly touches_i1_or_i2: boolean;
}

const DIGEST_TIME_PATTERN = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u;
const DIGEST_SLOT_PATTERN = /^\d{4}-\d{2}-\d{2}@(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u;
const ISO_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/u;
const RELATIVE_DURATION = /^([1-9][0-9]*)\s*([smhdw])$/iu;

const DURATION_UNIT_MS: Readonly<Record<string, number>> = Object.freeze({
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
});

const OWNER_IMMEDIATE_BLOCKED_KINDS: ReadonlySet<string> = new Set([
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
  'owner_park',
  'security_i1',
  'security_i2',
  'i1',
  'i2',
]);

const TARGET_KIND_ORDER: Readonly<Record<OwnerInboxTargetKind, number>> = Object.freeze({
  parent: 0,
  issue: 1,
  pull_request: 2,
});

function optionalField(body: string, name: string): string | null {
  const value = field(body, name);
  return value === null || value === '' ? null : value;
}

const MAX_ECMA_DATE_MS = 8_640_000_000_000_000;
const NOTIFY_CHANNEL_SET: ReadonlySet<string> = new Set(NOTIFY_CHANNELS);

function formatFiniteIsoDate(ms: number): string | null {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_ECMA_DATE_MS) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Parse a positive relative duration (`30m`, `24h`, `7d`, `2w`, `60s`) into milliseconds; null when invalid or out of range. */
export function parseRelativeDurationMs(raw: string): number | null {
  const match = RELATIVE_DURATION.exec(raw.trim());
  if (match === null) return null;
  const amount = Number(match[1]);
  const unitMs = DURATION_UNIT_MS[match[2]!.toLowerCase()];
  if (!Number.isSafeInteger(amount) || unitMs === undefined) return null;
  const total = amount * unitMs;
  return Number.isSafeInteger(total) && total > 0 && total <= MAX_ECMA_DATE_MS ? total : null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(check.getTime())
    && check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day;
}

/** Parse an explicit ISO-8601 date or timestamp into canonical UTC ISO-8601; null when invalid or out of Date range. */
export function parseIsoDeadline(raw: string): string | null {
  const trimmed = raw.trim();
  const dateOnly = ISO_DATE_ONLY.exec(trimmed);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    return isValidCalendarDate(year, month, day) ? formatFiniteIsoDate(Date.UTC(year, month - 1, day)) : null;
  }
  const dateTime = ISO_DATETIME.exec(trimmed);
  if (dateTime === null) return null;
  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = dateTime[6] === undefined ? 0 : Number(dateTime[6]);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  const offset = dateTime[7]!;
  if (offset !== 'Z') {
    const offHour = Number(offset.slice(1, 3));
    const offMin = Number(offset.slice(4, 6));
    if (offHour > 23 || offMin > 59) return null;
  }
  return formatFiniteIsoDate(Date.parse(trimmed));
}

/**
 * Parse owner inbox fields from one protocol comment body.
 * `Reason:` -> `question`, optional `Recommendation:` -> `recommendation`,
 * optional `Default:` -> `default_action`, optional `Deadline:` or relative `After:`
 * (resolved from `createdAt`) -> `deadline`. Missing or out-of-range fields stay `null`; nothing is synthesized.
 */
export function parseOwnerInboxCommentFields(body: string, createdAt: string): OwnerInboxCommentFieldsV1 {
  const question = optionalField(body, 'Reason');
  const recommendation = optionalField(body, 'Recommendation');
  const default_action = optionalField(body, 'Default');
  const explicitDeadline = optionalField(body, 'Deadline');
  let deadline: string | null = null;
  if (explicitDeadline !== null) {
    deadline = parseIsoDeadline(explicitDeadline);
  } else {
    const afterRaw = optionalField(body, 'After');
    if (afterRaw !== null) {
      const baseMs = Date.parse(createdAt);
      const durationMs = parseRelativeDurationMs(afterRaw);
      if (Number.isFinite(baseMs) && durationMs !== null) {
        deadline = formatFiniteIsoDate(baseMs + durationMs);
      }
    }
  }
  return Object.freeze({ question, recommendation, default_action, deadline });
}

/** Render one `repo-harness release set go` protocol comment. `rh board post release-set-go` uses this serializer. */
export function renderReleaseSetGoComment(fields: ReleaseSetGoCommentFieldsV1): string {
  return [
    RELEASE_SET_GO_HEADER,
    `Reason: ${fields.reason}`,
    ...(fields.recommendation != null ? [`Recommendation: ${fields.recommendation}`] : []),
    ...(fields.deadline != null ? [`Deadline: ${fields.deadline}`] : []),
    ...(fields.after != null ? [`After: ${fields.after}`] : []),
  ].join('\n');
}

/** Parse one `repo-harness release set go` protocol comment; null when header or required `Reason:` is missing. */
export function parseReleaseSetGoComment(comment: BoardCommentV1): OwnerInboxCommentFieldsV1 | null {
  const header = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]?.trim();
  if (header !== RELEASE_SET_GO_HEADER) return null;
  const parsed = parseOwnerInboxCommentFields(comment.body, comment.created_at);
  if (parsed.question === null) return null;
  return Object.freeze({
    question: parsed.question,
    recommendation: parsed.recommendation,
    default_action: null,
    deadline: parsed.deadline,
  });
}

function findCommentByUrl(page: BoardCommentPageV1 | undefined, url: string): BoardCommentV1 | undefined {
  if (page === undefined) return undefined;
  const id = commentId(url);
  return page.comments.find(comment => comment.url === url || (id !== null && commentId(comment.url) === id));
}

function effectiveMergeHold(
  existing: BoardMergeHoldV1,
  page: BoardCommentPageV1 | undefined,
  scoped: boolean,
  headSha?: string | null,
  context?: MergeHoldRepositoryContextV1,
): BoardMergeHoldV1 {
  if (existing.status === 'unknown' && page !== undefined && !page.truncated) {
    return readMergeHold(page, scoped, headSha, context);
  }
  return existing;
}

function projectHoldRecords(
  parentNumber: number,
  targetKind: OwnerInboxTargetKind,
  targetNumber: number,
  hold: BoardMergeHoldV1,
  page: BoardCommentPageV1 | undefined,
  observedAt: string,
): OwnerInboxItemV1[] {
  if (hold.status !== 'held') return [];
  const items: OwnerInboxItemV1[] = [];
  for (const record of hold.holds) {
    items.push(projectOneHoldRecord(parentNumber, targetKind, targetNumber, record, page, observedAt));
  }
  return items;
}

function projectOneHoldRecord(
  parentNumber: number,
  targetKind: OwnerInboxTargetKind,
  targetNumber: number,
  record: BoardMergeHoldRecordV1,
  page: BoardCommentPageV1 | undefined,
  observedAt: string,
): OwnerInboxItemV1 {
  const comment = findCommentByUrl(page, record.comment_url);
  const createdAt = comment?.created_at ?? observedAt;
  const parsed = comment === undefined
    ? { question: null, recommendation: null, default_action: null, deadline: null }
    : parseOwnerInboxCommentFields(comment.body, createdAt);
  const category: OwnerInboxCategory = record.park !== undefined ? record.park.category : 'blocking_hold';
  const defaultAction = category === 'owner_question' ? parsed.default_action : null;
  const deadline = category === 'owner_question' ? parsed.deadline : null;
  const question = parsed.question
    ?? record.park?.reason
    ?? `Blocking merge hold on ${targetKind} #${targetNumber} requires owner decision.`;
  return Object.freeze({
    parent: parentNumber,
    target_kind: targetKind,
    target_number: targetNumber,
    category,
    question,
    recommendation: parsed.recommendation,
    default_action: defaultAction,
    deadline,
    url: record.comment_url,
    created_at: createdAt,
  });
}

function commentSecond(createdAt: string): number | null {
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * Open `repo-harness release set go` entries on a thread.
 * Only a `WRITE_ACCESS` comment counts as a protocol entry, and only a strictly newer
 * canonical `WRITE_ACCESS` `repo-harness decision` comment (`parseDecisionComment`) whose `Re:`
 * names its comment ID closes it. Plain GitHub comments (including owner replies) never resolve
 * or act on an inbox entry.
 */
function projectOpenReleaseSetGoEntries(
  parentNumber: number,
  targetKind: OwnerInboxTargetKind,
  targetNumber: number,
  page: BoardCommentPageV1 | undefined,
): OwnerInboxItemV1[] {
  if (page === undefined) return [];
  const entries = protocolComments(page, RELEASE_SET_GO_HEADER);
  if (entries.length === 0) return [];
  const decisions = protocolComments(page, DECISION_HEADER)
    .map(decision => parseDecisionComment(decision))
    .filter((decision): decision is NonNullable<typeof decision> => decision !== null);
  const items: OwnerInboxItemV1[] = [];
  for (const entry of entries) {
    const id = commentId(entry.url);
    const entrySec = commentSecond(entry.created_at);
    const resolved = id !== null && entrySec !== null && decisions.some((decision) => {
      const decisionSec = commentSecond(decision.created_at);
      return decisionSec !== null && decisionSec > entrySec && decision.re === id;
    });
    if (resolved) continue;
    const parsed = parseReleaseSetGoComment(entry);
    if (parsed === null || parsed.question === null) continue;
    items.push(Object.freeze({
      parent: parentNumber,
      target_kind: targetKind,
      target_number: targetNumber,
      category: 'release_set_go',
      question: parsed.question,
      recommendation: parsed.recommendation,
      default_action: null,
      deadline: parsed.deadline,
      url: entry.url,
      created_at: entry.created_at,
    }));
  }
  return items;
}

function projectBoardOwnerItems(entry: OwnerInboxBoardInputV1): OwnerInboxItemV1[] {
  const { board, comments } = entry;
  if (board.parent.state !== 'open') return [];
  const parentNumber = board.parent.number;
  const items: OwnerInboxItemV1[] = [];

  const parentPage = comments?.get(parentNumber);
  const parentHold = effectiveMergeHold(board.merge_hold, parentPage, true, undefined, {
    parentRepository: board.parent.repository ?? board.repository,
    boardRepository: board.repository,
  });
  items.push(...projectHoldRecords(parentNumber, 'parent', parentNumber, parentHold, parentPage, board.observed_at));
  items.push(...projectOpenReleaseSetGoEntries(parentNumber, 'parent', parentNumber, parentPage));

  const openItems = new Map<number, BoardItemV1>(
    board.items.filter(item => item.state === 'open').map(item => [item.number, item] as const),
  );
  for (const item of openItems.values()) {
    const page = comments?.get(item.number);
    const hold = effectiveMergeHold(item.merge_hold, page, false);
    items.push(...projectHoldRecords(parentNumber, 'issue', item.number, hold, page, board.observed_at));
    items.push(...projectOpenReleaseSetGoEntries(parentNumber, 'issue', item.number, page));
  }

  if (board.plan.status === 'observed') {
    for (const planHold of board.plan.block.holds) {
      const targetKind: OwnerInboxTargetKind | null = planHold.issue === parentNumber
        ? 'parent'
        : (openItems.has(planHold.issue) ? 'issue' : null);
      if (targetKind === null) continue;
      items.push(Object.freeze({
        parent: parentNumber,
        target_kind: targetKind,
        target_number: planHold.issue,
        category: 'blocking_hold',
        question: planHold.reason,
        recommendation: null,
        default_action: null,
        deadline: null,
        url: board.plan.comment_url,
        created_at: board.plan.created_at,
      }));
    }
  }

  for (const pr of board.pull_requests) {
    if (pr.state !== 'open') continue;
    const page = comments?.get(pr.number);
    const hold = effectiveMergeHold(pr.merge_hold, page, false, pr.head_sha);
    const projected = projectHoldRecords(parentNumber, 'pull_request', pr.number, hold, page, board.observed_at);
    items.push(...projected);
    items.push(...projectOpenReleaseSetGoEntries(parentNumber, 'pull_request', pr.number, page));
    const requiredPark = pr.autopilot_merge?.required_park;
    if (requiredPark != null && !projected.some(item => item.category === requiredPark.category)) {
      items.push(Object.freeze({
        parent: parentNumber,
        target_kind: 'pull_request',
        target_number: pr.number,
        category: requiredPark.category,
        question: requiredPark.reason,
        recommendation: null,
        default_action: null,
        deadline: null,
        url: pr.url,
        created_at: pr.head_committed_at,
      }));
    }
  }

  return items;
}

/**
 * Project open owner-facing items across open batch parents into a single read-only inbox document.
 * Deduplicates by `(parent, target_kind, target_number, url, category)` and sorts deterministically.
 */
export function projectOwnerInbox(input: OwnerInboxProjectInputV1): OwnerInboxV1 {
  const openBoards = input.boards.filter(entry => entry.board.parent.state === 'open');
  const parents = [...new Set(openBoards.map(entry => entry.board.parent.number))].sort((a, b) => a - b);
  const seen = new Set<string>();
  const items: OwnerInboxItemV1[] = [];
  for (const entry of openBoards) {
    for (const item of projectBoardOwnerItems(entry)) {
      const key = `${item.parent}:${item.target_kind}:${item.target_number}:${item.category}:${item.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  items.sort((left, right) =>
    left.parent - right.parent
    || TARGET_KIND_ORDER[left.target_kind] - TARGET_KIND_ORDER[right.target_kind]
    || left.target_number - right.target_number
    || left.created_at.localeCompare(right.created_at)
    || left.url.localeCompare(right.url));
  return Object.freeze({
    protocol: OWNER_INBOX_PROTOCOL,
    kind: OWNER_INBOX_KIND,
    observed_at: input.observed_at,
    repository: input.repository,
    parents: Object.freeze(parents),
    items: Object.freeze(items),
  });
}

function timeToMinutes(hhmm: string): number {
  const match = DIGEST_TIME_PATTERN.exec(hhmm);
  if (match === null) {
    throw new OwnerInboxError('owner_inbox_invalid_option', `digest time must be HH:MM (24-hour): ${JSON.stringify(hhmm)}`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Parse and validate exactly two distinct local `HH:MM` digest times, sorted ascending. */
export function parseDigestTimes(raw: string | readonly string[]): readonly [string, string] {
  const parts = typeof raw === 'string'
    ? raw.split(',').map(part => part.trim()).filter(Boolean)
    : raw.map(part => (typeof part === 'string' ? part.trim() : ''));
  if (parts.length !== 2) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'digest --times requires exactly two comma-separated HH:MM local times (for example 09:00,18:00)');
  }
  const validated = parts.map(part => ({ value: part, minutes: timeToMinutes(part) }));
  if (validated[0]!.minutes === validated[1]!.minutes) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'digest --times requires two distinct local times');
  }
  validated.sort((left, right) => left.minutes - right.minutes);
  return Object.freeze([validated[0]!.value, validated[1]!.value] as const);
}

/**
 * Resolve the two local owner digest times from an explicit `--times` value, else
 * `REPO_HARNESS_OWNER_DIGEST_TIMES` when set and non-empty, else `DEFAULT_OWNER_DIGEST_TIMES` (`09:00,18:00`).
 */
export function resolveConfiguredOwnerDigestTimes(
  explicit: string | readonly string[] | undefined,
  env: NodeJS.ProcessEnv = {},
): readonly [string, string] {
  if (explicit !== undefined) return parseDigestTimes(explicit);
  const fromEnv = env[OWNER_DIGEST_TIMES_ENV_KEY]?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return parseDigestTimes(fromEnv);
  return DEFAULT_OWNER_DIGEST_TIMES;
}

/** Parse an explicit `--now <iso>` CLI argument into a valid Date. */
export function parseOwnerDigestNow(raw: string): Date {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new OwnerInboxError('owner_inbox_invalid_option', '--now must be a valid ISO-8601 timestamp');
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new OwnerInboxError('owner_inbox_invalid_option', `invalid --now timestamp: ${JSON.stringify(raw)}`);
  }
  return new Date(ms);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Format a Date into its local calendar date `YYYY-MM-DD`. */
export function localDateStamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Forbid live `rh owner digest --now` sends ahead of real wall time (either a later clock time today or a
 * future calendar date) so `last_sent_slot` can never be stamped in the future and suppress real scheduled
 * digests. Future timestamps are allowed only with `--dry-run`.
 */
export function assertOwnerDigestNowAllowed(effectiveNow: Date, realNow: Date, dryRun: boolean): void {
  if (!(effectiveNow instanceof Date) || !Number.isFinite(effectiveNow.getTime())) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'now must be a valid Date');
  }
  if (!(realNow instanceof Date) || !Number.isFinite(realNow.getTime())) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'real_now must be a valid Date');
  }
  if (dryRun) return;
  if (effectiveNow.getTime() > realNow.getTime()) {
    throw new OwnerInboxError(
      'owner_inbox_invalid_option',
      `--now timestamp ${effectiveNow.toISOString()} is in the future (now is ${realNow.toISOString()}); pass --dry-run to preview future digest slots`,
    );
  }
}

/**
 * Pure digest slot decision for two configurable local times (default `['09:00', '18:00']`).
 * Returns the due `YYYY-MM-DD@HH:MM` local slot when today's latest reached slot has not been sent yet,
 * or `null` before today's first slot or when `lastSentSlot` already covers the current slot.
 */
export function dueDigestSlot(
  now: Date,
  times: readonly string[] = DEFAULT_OWNER_DIGEST_TIMES,
  lastSentSlot: string | null = null,
): string | null {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'now must be a valid Date');
  }
  if (lastSentSlot !== null && !DIGEST_SLOT_PATTERN.test(lastSentSlot)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `invalid last_sent_slot: ${JSON.stringify(lastSentSlot)}`);
  }
  const sorted = parseDigestTimes(times);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  let latest: string | null = null;
  for (const candidate of sorted) {
    if (timeToMinutes(candidate) <= nowMinutes) latest = candidate;
  }
  if (latest === null) return null;
  const slot = `${localDateStamp(now)}@${latest}`;
  if (lastSentSlot !== null && lastSentSlot >= slot) return null;
  return slot;
}

export function defaultOwnerDigestState(): OwnerDigestStateV1 {
  return Object.freeze({
    protocol: OWNER_DIGEST_STATE_PROTOCOL,
    last_sent_slot: null,
    last_sent_at: null,
  });
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/** Deterministic SHA-256 hex fingerprint of exact outbound notification text, used to guard per-channel chunk cursors. */
export function notifyContentSha256(text: string): string {
  return sha256Hex(text);
}

/** Reuse stored per-channel chunk cursors only when `content_sha256` matches the current outbound text. */
export function reusableSentChunks(
  storedChunks: Readonly<Partial<Record<NotifyChannel, number>>> | undefined,
  storedContentSha256: string | undefined,
  currentContentSha256: string,
): Readonly<Partial<Record<NotifyChannel, number>>> | undefined {
  if (storedChunks === undefined || storedContentSha256 !== currentContentSha256) return undefined;
  return Object.keys(storedChunks).length > 0 ? storedChunks : undefined;
}

const PENDING_SLOT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'slot',
  'sent_channels',
  'sent_chunks',
  'content_sha256',
  'channel_targets',
  'chunk_sequence_sha256',
]);

function decodeChannelShaMap(
  raw: unknown,
  fieldName: string,
  allowedChannels: ReadonlySet<NotifyChannel>,
): Readonly<Partial<Record<NotifyChannel, string>>> {
  if (!isRecord(raw)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `owner digest pending_slot.${fieldName} must be an object`);
  }
  const out: Partial<Record<NotifyChannel, string>> = {};
  for (const [channel, digest] of Object.entries(raw)) {
    if (!NOTIFY_CHANNEL_SET.has(channel) || !allowedChannels.has(channel as NotifyChannel)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', `invalid pending_slot.${fieldName} channel: ${JSON.stringify(channel)}`);
    }
    if (typeof digest !== 'string' || !SHA256_HEX_PATTERN.test(digest)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', `invalid pending_slot.${fieldName} digest for ${channel}`);
    }
    out[channel as NotifyChannel] = digest;
  }
  if (Object.keys(out).length === 0) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `owner digest pending_slot.${fieldName} must not be empty when present`);
  }
  return Object.freeze(out);
}

function decodePendingSlot(value: unknown, lastSentSlot: string | null): OwnerDigestPendingSlotV1 | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest state pending_slot must be an object or null');
  }
  for (const key of Object.keys(value)) {
    if (!PENDING_SLOT_ALLOWED_KEYS.has(key)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', `unknown owner digest pending_slot field: ${JSON.stringify(key)}`);
    }
  }
  if (!('slot' in value) || !('sent_channels' in value)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot requires slot and sent_channels');
  }
  const slot = value.slot;
  if (typeof slot !== 'string' || !DIGEST_SLOT_PATTERN.test(slot)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.slot must be YYYY-MM-DD@HH:MM');
  }
  if (lastSentSlot !== null && slot <= lastSentSlot) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.slot must be newer than last_sent_slot');
  }
  const rawChannels = value.sent_channels;
  if (!Array.isArray(rawChannels)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.sent_channels must be an array of notify channels');
  }
  const seen = new Set<NotifyChannel>();
  const channels: NotifyChannel[] = [];
  for (const entry of rawChannels) {
    if (typeof entry !== 'string' || !NOTIFY_CHANNEL_SET.has(entry) || seen.has(entry as NotifyChannel)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', `invalid or duplicate pending_slot channel: ${JSON.stringify(entry)}`);
    }
    seen.add(entry as NotifyChannel);
    channels.push(entry as NotifyChannel);
  }
  let contentSha256: string | undefined;
  if (value.content_sha256 !== undefined) {
    if (typeof value.content_sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.content_sha256)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.content_sha256 must be a 64-char lowercase hex SHA-256');
    }
    if (value.sent_chunks === undefined) {
      throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.content_sha256 requires sent_chunks');
    }
    contentSha256 = value.content_sha256;
  }
  let sentChunks: Readonly<Partial<Record<NotifyChannel, number>>> | undefined;
  const chunkChannels = new Set<NotifyChannel>();
  if (value.sent_chunks !== undefined) {
    if (contentSha256 === undefined) {
      throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.sent_chunks requires content_sha256');
    }
    if (!isRecord(value.sent_chunks)) {
      throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.sent_chunks must be an object');
    }
    const decodedChunks: Partial<Record<NotifyChannel, number>> = {};
    for (const [channel, count] of Object.entries(value.sent_chunks)) {
      if (!NOTIFY_CHANNEL_SET.has(channel) || seen.has(channel as NotifyChannel)) {
        throw new OwnerInboxError('owner_inbox_invalid_state', `invalid or completed pending_slot sent_chunks channel: ${JSON.stringify(channel)}`);
      }
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
        throw new OwnerInboxError('owner_inbox_invalid_state', `invalid pending_slot sent_chunks count for ${channel}: ${JSON.stringify(count)}`);
      }
      decodedChunks[channel as NotifyChannel] = count;
      chunkChannels.add(channel as NotifyChannel);
    }
    if (chunkChannels.size === 0) {
      throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot.sent_chunks must not be empty when present');
    }
    sentChunks = Object.freeze(decodedChunks);
  }
  if (channels.length === 0 && sentChunks === undefined) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest pending_slot requires at least one completed channel or confirmed chunk count');
  }
  const activeChannels = new Set<NotifyChannel>([...seen, ...chunkChannels]);
  const channelTargets = value.channel_targets === undefined
    ? undefined
    : decodeChannelShaMap(value.channel_targets, 'channel_targets', activeChannels);
  const chunkSequenceSha = value.chunk_sequence_sha256 === undefined
    ? undefined
    : decodeChannelShaMap(value.chunk_sequence_sha256, 'chunk_sequence_sha256', chunkChannels);
  return Object.freeze({
    slot,
    sent_channels: Object.freeze(channels),
    ...(sentChunks === undefined ? {} : { sent_chunks: sentChunks }),
    ...(contentSha256 === undefined ? {} : { content_sha256: contentSha256 }),
    ...(channelTargets === undefined ? {} : { channel_targets: channelTargets }),
    ...(chunkSequenceSha === undefined ? {} : { chunk_sequence_sha256: chunkSequenceSha }),
  });
}

/** Strict boundary decoder for `<git-common-dir>/repo-harness/owner-digest-state.json`. */
export function decodeOwnerDigestState(value: unknown): OwnerDigestStateV1 {
  if (!isRecord(value)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest state must be a JSON object');
  }
  if (value.protocol !== OWNER_DIGEST_STATE_PROTOCOL) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `unsupported owner digest state protocol: ${String(value.protocol)}`);
  }
  const actual = Object.keys(value).sort().join(',');
  const baseKeys = 'last_sent_at,last_sent_slot,protocol';
  const withPendingKeys = 'last_sent_at,last_sent_slot,pending_slot,protocol';
  if (actual !== baseKeys && actual !== withPendingKeys) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `owner digest state fields are [${actual}], expected [${baseKeys}] or [${withPendingKeys}]`);
  }
  const slot = value.last_sent_slot;
  const sentAt = value.last_sent_at;
  if (slot !== null && (typeof slot !== 'string' || !DIGEST_SLOT_PATTERN.test(slot))) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest state last_sent_slot must be YYYY-MM-DD@HH:MM or null');
  }
  if (sentAt !== null && (typeof sentAt !== 'string' || !ISO_UTC_INSTANT.test(sentAt) || !Number.isFinite(Date.parse(sentAt)))) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest state last_sent_at must be a UTC ISO-8601 timestamp or null');
  }
  if ((slot === null) !== (sentAt === null)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'owner digest state last_sent_slot and last_sent_at must both be null or both be set');
  }
  const pending = decodePendingSlot(value.pending_slot, slot);
  return Object.freeze({
    protocol: OWNER_DIGEST_STATE_PROTOCOL,
    last_sent_slot: slot,
    last_sent_at: sentAt,
    ...(pending === null ? {} : { pending_slot: pending }),
  });
}

/** Merge completed channels, destination target fingerprints, and per-channel chunk cursors across retries. */
export function mergeNotifyChannelProgress(
  previousChannels: readonly NotifyChannel[],
  previousChunks: Readonly<Partial<Record<NotifyChannel, number>>> | undefined,
  succeededChannels: readonly NotifyChannel[],
  channelChunksSent: Readonly<Partial<Record<NotifyChannel, number>>> | undefined,
  previousTargets?: Readonly<Partial<Record<NotifyChannel, string>>>,
  newTargets?: Readonly<Partial<Record<NotifyChannel, string>>>,
  previousChunkSequenceSha?: Readonly<Partial<Record<NotifyChannel, string>>>,
  newChunkSequenceSha?: Readonly<Partial<Record<NotifyChannel, string>>>,
  failedChannels?: readonly NotifyChannel[],
): {
  readonly sent_channels: readonly NotifyChannel[];
  readonly sent_chunks: Readonly<Partial<Record<NotifyChannel, number>>> | undefined;
  readonly channel_targets: Readonly<Partial<Record<NotifyChannel, string>>> | undefined;
  readonly chunk_sequence_sha256: Readonly<Partial<Record<NotifyChannel, string>>> | undefined;
} {
  const failed = new Set<NotifyChannel>(failedChannels ?? []);
  const completed = new Set<NotifyChannel>();
  for (const channel of previousChannels) {
    if (NOTIFY_CHANNEL_SET.has(channel) && !failed.has(channel)) completed.add(channel);
  }
  for (const channel of succeededChannels) {
    if (NOTIFY_CHANNEL_SET.has(channel)) completed.add(channel);
  }
  const chunks: Partial<Record<NotifyChannel, number>> = {};
  const chunkSeqSha: Partial<Record<NotifyChannel, string>> = {};
  if (previousChunks !== undefined) {
    for (const [channel, count] of Object.entries(previousChunks)) {
      if (!NOTIFY_CHANNEL_SET.has(channel)) continue;
      const key = channel as NotifyChannel;
      if (completed.has(key)) continue;
      const targetChanged = previousTargets?.[key] !== undefined && newTargets?.[key] !== undefined && previousTargets[key] !== newTargets[key];
      const seqChanged = previousChunkSequenceSha?.[key] !== undefined && newChunkSequenceSha?.[key] !== undefined && previousChunkSequenceSha[key] !== newChunkSequenceSha[key];
      if (targetChanged || seqChanged) continue;
      if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
        chunks[key] = count;
        const prevSeq = previousChunkSequenceSha?.[key];
        if (typeof prevSeq === 'string' && SHA256_HEX_PATTERN.test(prevSeq)) chunkSeqSha[key] = prevSeq;
      }
    }
  }
  if (channelChunksSent !== undefined) {
    for (const [channel, count] of Object.entries(channelChunksSent)) {
      if (!NOTIFY_CHANNEL_SET.has(channel)) continue;
      const key = channel as NotifyChannel;
      if (completed.has(key)) continue;
      if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
        const targetChanged = previousTargets?.[key] !== undefined && newTargets?.[key] !== undefined && previousTargets[key] !== newTargets[key];
        const seqChanged = previousChunkSequenceSha?.[key] !== undefined && newChunkSequenceSha?.[key] !== undefined && previousChunkSequenceSha[key] !== newChunkSequenceSha[key];
        chunks[key] = targetChanged || seqChanged ? count : Math.max(chunks[key] ?? 0, count);
        const nextSeq = newChunkSequenceSha?.[key];
        if (typeof nextSeq === 'string' && SHA256_HEX_PATTERN.test(nextSeq)) chunkSeqSha[key] = nextSeq;
      }
    }
  }
  const targets: Partial<Record<NotifyChannel, string>> = {};
  const active = new Set<NotifyChannel>([...completed, ...(Object.keys(chunks) as NotifyChannel[])]);
  for (const source of [previousTargets, newTargets]) {
    if (source === undefined) continue;
    for (const [channel, digest] of Object.entries(source)) {
      if (!NOTIFY_CHANNEL_SET.has(channel)) continue;
      const key = channel as NotifyChannel;
      if (!active.has(key)) continue;
      if (typeof digest === 'string' && SHA256_HEX_PATTERN.test(digest)) targets[key] = digest;
    }
  }
  return Object.freeze({
    sent_channels: Object.freeze([...completed]),
    sent_chunks: Object.keys(chunks).length > 0 ? Object.freeze(chunks) : undefined,
    channel_targets: Object.keys(targets).length > 0 ? Object.freeze(targets) : undefined,
    chunk_sequence_sha256: Object.keys(chunkSeqSha).length > 0 ? Object.freeze(chunkSeqSha) : undefined,
  });
}

/** Record partially delivered channels and/or fingerprinted chunk cursors for `slot` without advancing `last_sent_slot`. */
export function recordOwnerDigestPartialState(
  previous: OwnerDigestStateV1,
  slot: string,
  sentChannels: readonly NotifyChannel[],
  sentChunks?: Readonly<Partial<Record<NotifyChannel, number>>>,
  contentSha256?: string,
  channelTargets?: Readonly<Partial<Record<NotifyChannel, string>>>,
  chunkSequenceSha256?: Readonly<Partial<Record<NotifyChannel, string>>>,
): OwnerDigestStateV1 {
  if (!DIGEST_SLOT_PATTERN.test(slot)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `invalid digest slot: ${JSON.stringify(slot)}`);
  }
  if (previous.last_sent_slot !== null && slot <= previous.last_sent_slot) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `partial digest slot ${slot} is not newer than last_sent_slot ${previous.last_sent_slot}`);
  }
  const merged = mergeNotifyChannelProgress([], undefined, sentChannels, sentChunks, undefined, channelTargets, undefined, chunkSequenceSha256);
  if (merged.sent_channels.length === 0 && merged.sent_chunks === undefined) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'partial digest state requires at least one succeeded channel or confirmed chunk count');
  }
  if (merged.sent_chunks !== undefined && (contentSha256 === undefined || !SHA256_HEX_PATTERN.test(contentSha256))) {
    throw new OwnerInboxError('owner_inbox_invalid_state', 'partial digest sent_chunks requires a valid 64-char hex content_sha256');
  }
  return Object.freeze({
    protocol: OWNER_DIGEST_STATE_PROTOCOL,
    last_sent_slot: previous.last_sent_slot,
    last_sent_at: previous.last_sent_at,
    pending_slot: Object.freeze({
      slot,
      sent_channels: merged.sent_channels,
      ...(merged.sent_chunks === undefined ? {} : { sent_chunks: merged.sent_chunks, content_sha256: contentSha256! }),
      ...(merged.channel_targets === undefined ? {} : { channel_targets: merged.channel_targets }),
      ...(merged.chunk_sequence_sha256 === undefined ? {} : { chunk_sequence_sha256: merged.chunk_sequence_sha256 }),
    }),
  });
}

export function recordOwnerDigestSentState(slot: string, now: Date): OwnerDigestStateV1 {
  if (!DIGEST_SLOT_PATTERN.test(slot)) {
    throw new OwnerInboxError('owner_inbox_invalid_state', `invalid digest slot: ${JSON.stringify(slot)}`);
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new OwnerInboxError('owner_inbox_invalid_option', 'now must be a valid Date');
  }
  return Object.freeze({
    protocol: OWNER_DIGEST_STATE_PROTOCOL,
    last_sent_slot: slot,
    last_sent_at: now.toISOString(),
  });
}

/** Build the Bot webhook `data` envelope for an owner digest with actionable text and structured inbox items. */
export function buildOwnerDigestWebhookData(slot: string, inbox: OwnerInboxV1, text: string): Record<string, unknown> {
  return {
    slot,
    repository: inbox.repository,
    parents: [...inbox.parents],
    item_count: inbox.items.length,
    text,
    items: inbox.items.map(item => ({
      parent: item.parent,
      target_kind: item.target_kind,
      target_number: item.target_number,
      category: item.category,
      question: item.question,
      recommendation: item.recommendation,
      default_action: item.default_action,
      deadline: item.deadline,
      url: item.url,
      created_at: item.created_at,
    })),
  };
}

function splitLongLine(line: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    let splitAt = rest.lastIndexOf(' ', maxChars);
    if (splitAt <= 0 || rest.slice(0, splitAt).trim().length === 0) splitAt = maxChars;
    if (splitAt > 1 && splitAt < rest.length) {
      const prev = rest.charCodeAt(splitAt - 1);
      const next = rest.charCodeAt(splitAt);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        splitAt -= 1;
      }
    }
    const head = rest.slice(0, splitAt).trimEnd();
    parts.push(head.length > 0 ? head : rest.slice(0, splitAt));
    rest = rest.slice(splitAt).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function splitBlockByLines(block: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of block.split('\n')) {
    const pieces = line.length <= maxChars ? [line] : splitLongLine(line, maxChars);
    for (const piece of pieces) {
      if (current.length === 0) {
        current = piece;
      } else if (current.length + 1 + piece.length <= maxChars) {
        current = `${current}\n${piece}`;
      } else {
        chunks.push(current);
        current = piece;
      }
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Split human-channel text (Discord <= 2000 chars, Telegram <= 4096 chars) cleanly along logical item/line
 * boundaries without dropping trailing URLs or reply instructions.
 */
export function splitHumanChannelText(text: string, maxChars: number): readonly string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new OwnerInboxError('owner_inbox_invalid_option', `maxChars must be a positive integer: ${String(maxChars)}`);
  }
  if (text.length <= maxChars) return Object.freeze([text]);
  const lines = text.split('\n');
  const blocks: string[] = [];
  let blockLines: string[] = [];
  for (const line of lines) {
    const isContinuation = blockLines.length > 0 && /^\s+/u.test(line);
    if (isContinuation) {
      blockLines.push(line);
    } else {
      if (blockLines.length > 0) blocks.push(blockLines.join('\n'));
      blockLines = [line];
    }
  }
  if (blockLines.length > 0) blocks.push(blockLines.join('\n'));

  const chunks: string[] = [];
  let current = '';
  for (const block of blocks) {
    if (block.length > maxChars) {
      if (current.length > 0) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitBlockByLines(block, maxChars));
      continue;
    }
    if (current.length === 0) {
      current = block;
    } else if (current.length + 1 + block.length <= maxChars) {
      current = `${current}\n${block}`;
    } else {
      chunks.push(current);
      current = block;
    }
  }
  if (current.length > 0) chunks.push(current);
  return Object.freeze(chunks);
}

function targetLabel(item: OwnerInboxItemV1): string {
  if (item.target_kind === 'parent') return `parent #${item.target_number}`;
  if (item.target_kind === 'pull_request') return `PR #${item.target_number}`;
  return `issue #${item.target_number}`;
}

/**
 * Format the owner inbox digest text. Returns `null` when the inbox is empty so an empty inbox sends nothing.
 */
export function formatOwnerInboxDigest(inbox: OwnerInboxV1): string | null {
  if (inbox.items.length === 0) return null;
  const header = `Owner inbox (${inbox.repository}) — ${inbox.items.length} open item${inbox.items.length === 1 ? '' : 's'}:`;
  const entries = inbox.items.map((item, index) => [
    `${index + 1}. [${item.category}] ${targetLabel(item)} (parent #${item.parent})`,
    `   Question: ${item.question}`,
    `   Recommendation: ${item.recommendation ?? 'none'}`,
    `   Default: ${item.default_action ?? 'none'}`,
    `   Deadline: ${item.deadline ?? 'none'}`,
    `   URL: ${item.url}`,
  ].join('\n'));
  const footer = 'Reply in one message in the orchestrator pane. A GitHub comment or notify reply never starts an action.';
  return [header, ...entries, footer].join('\n');
}

/** Human-readable rendering for `rh owner inbox`. */
export function formatOwnerInboxText(inbox: OwnerInboxV1): string {
  return formatOwnerInboxDigest(inbox) ?? `Owner inbox (${inbox.repository}): empty (0 open items).`;
}

/**
 * Pure human-channel immediate-push gate (`Slack`, `Discord`, `Telegram`).
 * Allows immediate push ONLY for:
 * - new P0 attention findings (`attention.finding`)
 * - new P1 attention findings on I1/I2 (`attention.finding`)
 * - owner notices for a stuck orchestrator (`attention.finding` with the owner route)
 * - `merge.outcome_unknown`
 * - `agent.blocked` tied to owner parks or I1/I2 blocks (never routine worker permission prompts)
 * - non-empty `owner.digest` deliveries
 */
export function shouldNotifyHumanChannel(input: HumanChannelNotifyInputV1): boolean {
  switch (input.kind) {
    case MERGE_OUTCOME_UNKNOWN_EVENT_KIND:
      return true;
    case ATTENTION_FINDING_EVENT_KIND:
      if (!input.is_new) return false;
      if (input.priority === 'P0' || input.owner_notice === true) return true;
      return input.priority === 'P1' && input.touches_i1_or_i2 === true;
    case 'agent.blocked': {
      if (input.touches_i1_or_i2 === true) return true;
      if (input.owner_park_category != null && isAutopilotParkCategory(input.owner_park_category)) return true;
      if (typeof input.blocked_kind === 'string' && OWNER_IMMEDIATE_BLOCKED_KINDS.has(input.blocked_kind.trim().toLowerCase())) {
        return true;
      }
      return false;
    }
    case OWNER_DIGEST_EVENT_KIND:
      return Number.isSafeInteger(input.item_count) && input.item_count > 0;
  }
}

const I1_I2_HIGH_SIGNALS: ReadonlySet<string> = new Set(['secrets', 'deletion']);
const PARK_CATEGORY_PRECEDENCE: readonly AutopilotParkCategory[] = Object.freeze([
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
]);

function hasCredentialLabel(labels: readonly string[] | undefined): boolean {
  return labels?.some(label => label.trim().toLowerCase() === 'touches:credentials') ?? false;
}

function filesTouchI1OrI2(files: readonly string[] | null | undefined): boolean {
  if (files == null) return false;
  return pathHighHits(files).some(hit => I1_I2_HIGH_SIGNALS.has(hit.signal));
}

function prFilesTouchI1OrI2(files: readonly string[] | null | undefined): boolean {
  if (files == null) return false;
  return filesTouchI1OrI2(files)
    || autopilotParkRequirements(files, false).some(park => park.category === 'high_security_uncertain');
}

function holdParkCategories(
  hold: BoardMergeHoldV1 | null | undefined,
  issueNumbers?: readonly number[],
  context?: MergeHoldRepositoryContextV1,
): AutopilotParkCategory[] {
  if (hold == null || hold.status !== 'held') return [];
  const categories: AutopilotParkCategory[] = [];
  for (const record of hold.holds) {
    if (record.park === undefined) continue;
    if (record.issues !== null && issueNumbers !== undefined) {
      if (context === undefined) {
        throw new BoardSourceError('repository is required to match a scoped parent merge hold');
      }
      if (!holdRecordMatchesIssues(record, issueNumbers, context)) continue;
    }
    categories.push(record.park.category);
  }
  return categories;
}

/** True when an attention finding's linked issues or pull requests touch I1 (credentials/secrets) or I2 (irreversible deletion). */
export function findingTouchesI1OrI2(board: BoardV1, finding: Pick<BoardFindingV1, 'issues' | 'pull_requests'>): boolean {
  const issueSet = new Set(finding.issues);
  const prSet = new Set(finding.pull_requests);
  const itemsByNumber = new Map(board.items.map(item => [item.number, item] as const));
  const linkedIssueNumbers = new Set(issueSet);
  for (const item of board.items) {
    if (!issueSet.has(item.number)) continue;
    if (hasCredentialLabel(item.labels)) return true;
    if (holdParkCategories(item.merge_hold).includes('high_security_uncertain')) return true;
  }
  for (const pr of board.pull_requests) {
    const linked = prSet.has(pr.number)
      || (pr.state === 'open' && [...pr.closes, ...pr.refs].some(number => issueSet.has(number)));
    if (!linked) continue;
    for (const number of pr.closes) linkedIssueNumbers.add(number);
    for (const number of pr.refs) linkedIssueNumbers.add(number);
    if (pr.autopilot_merge?.required_park?.category === 'high_security_uncertain') return true;
    if (holdParkCategories(pr.merge_hold).includes('high_security_uncertain')) return true;
    const prLinkedItems = [...pr.closes, ...pr.refs]
      .map(number => itemsByNumber.get(number))
      .filter((item): item is BoardItemV1 => item !== undefined);
    if (prLinkedItems.some(item => hasCredentialLabel(item.labels))) return true;
    if (prLinkedItems.some(item => holdParkCategories(item.merge_hold).includes('high_security_uncertain'))) return true;
    if (prFilesTouchI1OrI2(pr.files)) return true;
  }
  return holdParkCategories(board.merge_hold, [...linkedIssueNumbers], {
    parentRepository: board.parent.repository ?? board.repository,
    boardRepository: board.repository,
  }).includes('high_security_uncertain');
}

/** Build the dotted `attention.finding` notify event payload for an urgent new attention finding. */
export function buildAttentionFindingNotifyEvent(
  board: BoardV1,
  finding: BoardFindingV1,
  touchesI1OrI2: boolean,
): {
  readonly repository: string | null;
  readonly kind: typeof ATTENTION_FINDING_EVENT_KIND;
  readonly data: Record<string, unknown>;
  readonly text: string;
} {
  return {
    repository: notifyEventRepositoryName(board.repository),
    kind: ATTENTION_FINDING_EVENT_KIND,
    data: {
      parent: board.parent.number,
      rule: finding.rule,
      priority: finding.priority,
      route: finding.route,
      is_new: true,
      touches_i1_or_i2: touchesI1OrI2,
      issues: [...finding.issues],
      pull_requests: [...finding.pull_requests],
      terminals: [...finding.terminals],
      message: finding.message,
    },
    text: `[rh-attention] ${finding.priority} ${finding.rule} (${board.repository} #${board.parent.number}): ${finding.message}`,
  };
}

/** Build the `attention.finding` event of one owner notice. The first finding fills the structured fields. */
export function buildOwnerAttentionNotifyEvent(board: BoardV1, notice: OwnerNoticeV1): ReturnType<typeof buildAttentionFindingNotifyEvent> {
  const [finding] = notice.findings;
  if (finding === undefined) throw new OwnerInboxError('owner_inbox_invalid_option', 'an owner notice needs a finding');
  const event = buildAttentionFindingNotifyEvent(board, finding, notice.findings.some(entry => findingTouchesI1OrI2(board, entry)));
  return { ...event, data: { ...event.data, route: 'owner', message: notice.text }, text: notice.text };
}

/** Build the dotted `merge.outcome_unknown` notify event payload when publication merge exits 5. */
export function buildMergeOutcomeUnknownNotifyEvent(input: {
  readonly repository: string;
  readonly pr: number;
  readonly parent?: number | null;
  readonly message: string;
}): {
  readonly repository: string | null;
  readonly kind: typeof MERGE_OUTCOME_UNKNOWN_EVENT_KIND;
  readonly data: Record<string, unknown>;
  readonly text: string;
} {
  return {
    repository: notifyEventRepositoryName(input.repository),
    kind: MERGE_OUTCOME_UNKNOWN_EVENT_KIND,
    data: {
      repository: input.repository,
      pr: input.pr,
      ...(input.parent != null ? { parent: input.parent } : {}),
      error: 'merge_outcome_unknown',
      message: input.message,
    },
    text: `P0 merge_outcome_unknown (${input.repository} PR #${input.pr}${input.parent != null ? `, parent #${input.parent}` : ''}): ${input.message}. Stop and inspect on GitHub before any retry.`,
  };
}

/**
 * Pure board-derived classification for an `agent.blocked` turn.
 * Keeps `owner_park_category` restricted to active PR/issue/parent board park holds, while deriving
 * `touches_i1_or_i2` from `touches:credentials` labels, `high_security_uncertain` parks,
 * `AUTOPILOT_OWNER_PARK_PATHS.high_security_uncertain`, and `REVIEW_HIGH_LIST` I1/I2 (`secrets`/`deletion`) signals.
 */
export function classifyBoardBlockedContext(input: {
  readonly pr_hold?: BoardMergeHoldV1 | null;
  readonly pr_files?: readonly string[] | null;
  readonly pr_labels?: readonly string[];
  readonly issue_holds?: readonly (BoardMergeHoldV1 | null | undefined)[];
  readonly issue_labels?: readonly string[];
  readonly parent_hold?: BoardMergeHoldV1 | null;
  readonly issue_numbers?: readonly number[];
  readonly repository?: string;
  readonly parent_repository?: string;
}): BlockedBoardContextV1 | null {
  const holdContext = input.repository === undefined
    ? undefined
    : { parentRepository: input.parent_repository ?? input.repository, boardRepository: input.repository };
  const categories = new Set<AutopilotParkCategory>([
    ...holdParkCategories(input.pr_hold),
    ...(input.issue_holds ?? []).flatMap(hold => holdParkCategories(hold)),
    ...holdParkCategories(input.parent_hold, input.issue_numbers, holdContext),
  ]);
  const touchesCredentials = hasCredentialLabel(input.pr_labels) || hasCredentialLabel(input.issue_labels);
  const touchesI1OrI2 = touchesCredentials
    || categories.has('high_security_uncertain')
    || prFilesTouchI1OrI2(input.pr_files);
  const ownerParkCategory = PARK_CATEGORY_PRECEDENCE.find(category => categories.has(category)) ?? null;
  if (ownerParkCategory === null && !touchesI1OrI2) return null;
  return Object.freeze({
    owner_park_category: ownerParkCategory,
    touches_i1_or_i2: touchesI1OrI2,
  });
}

/** Sanitize `owner/name` into a valid `botEvent` repository name (no slashes; null when invalid). */
export function notifyEventRepositoryName(repository: string): string | null {
  const leaf = repository.includes('/') ? repository.slice(repository.lastIndexOf('/') + 1) : repository;
  return /^[\w.-]{1,128}$/u.test(leaf) ? leaf : null;
}
