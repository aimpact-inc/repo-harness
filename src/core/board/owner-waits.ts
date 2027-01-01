import type { BoardItemV1, BoardV1 } from './board-contract';
import { readMergeHold, type BoardMergeHoldRecordV1, type BoardMergeHoldV1, type MergeHoldRepositoryContextV1 } from './merge-hold';
import type { OwnerParkCategory } from './owner-park';
import {
  DECISION_HEADER,
  commentId,
  field,
  parseDecisionComment,
  protocolComments,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from './source';

/**
 * Pure owner-wait projection consumed by BBS parent facts (`src/effects/board/parent-facts.ts`)
 * and the BBS journal contract (`src/core/board/bbs/contract.ts`).
 */
export const OWNER_INBOX_PROTOCOL = 1 as const;
export const OWNER_INBOX_KIND = 'repo-harness.owner-inbox' as const;
export const RELEASE_SET_GO_HEADER = 'repo-harness release set go' as const;

export type OwnerInboxCategory =
  | OwnerParkCategory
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

const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/u;
const RELATIVE_DURATION = /^([1-9][0-9]*)\s*([smhdw])$/iu;
const MAX_ECMA_DATE_MS = 8_640_000_000_000_000;

const DURATION_UNIT_MS: Readonly<Record<string, number>> = Object.freeze({
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
});

const TARGET_KIND_ORDER: Readonly<Record<OwnerInboxTargetKind, number>> = Object.freeze({
  parent: 0,
  issue: 1,
  pull_request: 2,
});

function optionalField(body: string, name: string): string | null {
  const value = field(body, name);
  return value === null || value === '' ? null : value;
}

function formatFiniteIsoDate(ms: number): string | null {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_ECMA_DATE_MS) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseRelativeDurationMs(raw: string): number | null {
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

function parseIsoDeadline(raw: string): string | null {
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

export function renderReleaseSetGoComment(fields: ReleaseSetGoCommentFieldsV1): string {
  return [
    RELEASE_SET_GO_HEADER,
    `Reason: ${fields.reason}`,
    ...(fields.recommendation != null ? [`Recommendation: ${fields.recommendation}`] : []),
    ...(fields.deadline != null ? [`Deadline: ${fields.deadline}`] : []),
    ...(fields.after != null ? [`After: ${fields.after}`] : []),
  ].join('\n');
}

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

function projectHoldRecords(
  parentNumber: number,
  targetKind: OwnerInboxTargetKind,
  targetNumber: number,
  hold: BoardMergeHoldV1,
  page: BoardCommentPageV1 | undefined,
  observedAt: string,
): OwnerInboxItemV1[] {
  if (hold.status !== 'held') return [];
  return hold.holds.map(record => projectOneHoldRecord(parentNumber, targetKind, targetNumber, record, page, observedAt));
}

function commentSecond(createdAt: string): number | null {
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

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
    items.push(...projectHoldRecords(parentNumber, 'pull_request', pr.number, hold, page, board.observed_at));
    items.push(...projectOpenReleaseSetGoEntries(parentNumber, 'pull_request', pr.number, page));
  }

  return items;
}

/** Project open owner-wait items across open batch parents for BBS facts. */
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
