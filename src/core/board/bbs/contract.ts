import { decodeReaders } from '../../evidence/decode-readers';
import { parseIsoTimestampMs } from '../../publication/merge-readiness-checks';
import { QUESTION_BOUNDARIES, type AskQuestionV1, type QuestionBoundaryV1 } from '../attention-inbox/ask-question';
import type { OwnerInboxCategory, OwnerInboxItemV1, OwnerInboxTargetKind } from '../owner-waits';
import { OWNER_PARK_CATEGORIES } from '../owner-park';
import type { BoardV1 } from '../board-contract';

/** The version of a stored journal and of the file that holds the journals. Raise it when a stored row changes. */
export const BBS_PROTOCOL = 2;

export type BbsFreshness = 'fresh' | 'stale' | 'unknown';

export interface BbsCountsV1 {
  readonly unread: number | null;
  readonly active_assignments: number | null;
  readonly held_slots: number | null;
}

/** Membership and body availability are independent. Null tags mean that the body was unavailable. */
export interface BbsParentFactsV1 {
  readonly issues: readonly { readonly issue: number; readonly tags: readonly string[] | null }[];
  readonly owner_waits: readonly Pick<OwnerInboxItemV1, 'parent' | 'target_kind' | 'target_number' | 'category' | 'url' | 'created_at'>[];
  readonly waits_complete: boolean;
  readonly issues_complete: boolean;
  readonly merges_complete: boolean;
}

export interface BbsObservationV1 {
  readonly repository_id: string;
  readonly operator_repository_id: string;
  readonly parent: number;
  readonly board: BoardV1 | null;
  readonly facts: BbsParentFactsV1 | null;
  readonly freshness: BbsFreshness;
  readonly counts: BbsCountsV1 | null;
  readonly next_check_at: string | null;
  /** A complete repository observation, or null when the question store was unavailable. */
  readonly questions: readonly Pick<AskQuestionV1, 'repository_id' | 'question_id' | 'issue' | 'boundary' | 'state' | 'created_at'>[] | null;
}

export interface BbsParentV1 {
  readonly parent: number;
  readonly observed_at: string | null;
  readonly freshness: BbsFreshness;
}

export interface BbsWaitV1 {
  readonly kind: 'wait';
  readonly repository_id: string;
  readonly parent: number | null;
  readonly target_kind: OwnerInboxTargetKind | 'question';
  readonly target_number: number | null;
  readonly category: OwnerInboxCategory | QuestionBoundaryV1;
  readonly id: string;
  /** The time in the source record of the wait, never the time of a read. It is not a part of the id. */
  readonly created_at: string;
}

export interface BbsMergeV1 {
  readonly kind: 'merge';
  readonly repository_id: string;
  readonly parent: number;
  readonly pr: number;
  readonly merged_at: string | null;
}

export type BbsRowV1 = BbsWaitV1 | BbsMergeV1
  | { readonly kind: 'issue'; readonly repository_id: string; readonly parent: number; readonly issue: number;
      readonly tag_hashes: readonly string[] | null }
  | { readonly kind: 'watch'; readonly repository_id: string; readonly parent: number; readonly next_check_at: string | null;
      readonly issues_complete: boolean; readonly waits_complete: boolean; readonly merges_complete: boolean }
  | (BbsCountsV1 & { readonly kind: 'local'; readonly repository_id: string; readonly parent: null; readonly questions_observed: boolean });

export interface BbsEventV1 {
  readonly seq: number;
  readonly key: string;
  readonly row: BbsRowV1 | null;
}

export interface BbsJournalV1 {
  readonly protocol: typeof BBS_PROTOCOL;
  readonly repository_id: string;
  readonly epoch: string;
  readonly floor: number;
  readonly base: readonly BbsRowV1[];
  readonly events: readonly BbsEventV1[];
  readonly operator_repository_id: string | null;
  readonly parents: readonly BbsParentV1[];
}

export interface BbsContextV1 {
  readonly repository_id: string;
  readonly freshness: BbsFreshness;
  readonly records: readonly string[];
  readonly cursor: string;
  readonly more: boolean;
}

export interface BbsMatchV1 {
  readonly repository_id: string;
  readonly freshness: BbsFreshness;
  readonly judgment_required: true;
  readonly suggestions: readonly { readonly parent: number; readonly issue: number; readonly matches: number }[];
}

export interface BbsCardV1 extends BbsCountsV1 {
  readonly repository_id: string;
  readonly operator_repository_id: string;
  readonly freshness: BbsFreshness;
  readonly parents: readonly BbsParentV1[];
  readonly open_issues: number | null;
  readonly owner_waits: number | null;
  readonly next_check_at: string | null;
}

export interface BbsHomeV1 {
  /** Present only on an explicit live Factory read. */
  readonly factory?: import('./factory').FactoryLiveV1;
  readonly status: string;
  readonly repositories: readonly BbsCardV1[];
  readonly owner_waits: readonly BbsWaitV1[];
  readonly recent_merges: readonly BbsMergeV1[];
  readonly next_check_at: string | null;
}

export class BbsError extends Error {
  constructor(readonly code: 'bbs_invalid' | 'bbs_cursor_invalid' | 'bbs_cursor_expired' | 'bbs_limit' | 'bbs_not_ready') {
    super(code);
    this.name = 'BbsError';
  }
}

export const MAX_ROWS = 8192;
export const MAX_EVENTS = 2048;
export const MAX_TAGS = 32;
export const MAX_PARENTS = 128;
export const MAX_RECORDS = 19;
export const MAX_REPOSITORIES = 128;
export const MAX_WAITS = 1024;
export const MAX_MERGES = 20;
export const MAX_SUGGESTIONS = 5;

export function invalid(): never {
  throw new BbsError('bbs_invalid');
}

export const d = decodeReaders(invalid);
export const repository = (value: unknown) => d.match(value, /^[1-9][0-9]{0,19}$/u, 'repository');
export const operatorId = (value: unknown) => d.match(value, /^repo_[0-9a-f]{16}$/u, 'operator');
export const epochId = (value: unknown) => d.match(value, /^[A-Za-z0-9_-]{1,64}$/u, 'epoch');
export const digest = (value: unknown) => d.match(value, /^[a-f0-9]{64}$/u, 'digest');
export const count = (value: unknown) => d.count(value, 'count');
export const positive = (value: unknown) => count(value) || invalid();
export const freshness = (value: unknown): BbsFreshness => d.oneOf(value, ['fresh', 'stale', 'unknown'], 'freshness');

export function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 35) invalid();
  const ms = parseIsoTimestampMs(value);
  return ms === null ? invalid() : new Date(ms).toISOString();
}

export function bounded<T>(items: readonly T[], max: number): readonly T[] {
  if (items.length > max) throw new BbsError('bbs_limit');
  return items;
}

export function list(value: unknown, max: number): readonly unknown[] {
  return bounded(d.array(value, 'list'), max);
}

export function readCounts(row: Record<string, unknown>): BbsCountsV1 {
  return {
    unread: d.nullable(row.unread, count), active_assignments: d.nullable(row.active_assignments, count),
    held_slots: d.nullable(row.held_slots, count),
  };
}

export function readParents(value: unknown): BbsParentV1[] {
  let previous = 0;
  return list(value, MAX_PARENTS).map(item => {
    const row = d.obj(item, ['parent', 'observed_at', 'freshness'], 'parent');
    const parent = positive(row.parent);
    const observed_at = timestamp(row.observed_at);
    if (parent <= previous || (observed_at === null && row.freshness !== 'unknown')) invalid();
    previous = parent;
    return { parent, observed_at, freshness: freshness(row.freshness) };
  });
}

export function rowKey(row: BbsRowV1): string {
  const prefix = `${row.repository_id}:${row.parent ?? 0}:${row.kind}`;
  switch (row.kind) {
    case 'local': case 'watch': return prefix;
    case 'issue': return `${prefix}:${row.issue}`;
    case 'merge': return `${prefix}:${row.pr}`;
    case 'wait': return `${prefix}:${row.id}`;
  }
}

const ownerCategories = [...OWNER_PARK_CATEGORIES, 'blocking_hold', 'release_set_go'] as const;
const scope = ['kind', 'repository_id', 'parent'];

export function readRow(value: unknown): BbsRowV1 {
  const kind = (value as { kind?: unknown } | null)?.kind;
  const fields = (...keys: string[]) => d.obj(value, [...scope, ...keys], 'row');
  switch (kind) {
    case 'local': {
      const v = fields('unread', 'active_assignments', 'held_slots', 'questions_observed');
      if (v.parent !== null) invalid();
      return { kind, repository_id: repository(v.repository_id), parent: null, ...readCounts(v),
        questions_observed: d.bool(v.questions_observed, 'questions') };
    }
    case 'watch': {
      const v = fields('next_check_at', 'issues_complete', 'waits_complete', 'merges_complete');
      return { kind, repository_id: repository(v.repository_id), parent: positive(v.parent), next_check_at: timestamp(v.next_check_at),
        issues_complete: d.bool(v.issues_complete, 'issues'), waits_complete: d.bool(v.waits_complete, 'waits'),
        merges_complete: d.bool(v.merges_complete, 'merges') };
    }
    case 'issue': {
      const v = fields('issue', 'tag_hashes');
      const tags = d.nullable(v.tag_hashes, raw => list(raw, MAX_TAGS).map(digest));
      if (v.parent === v.issue || tags?.some((tag, i) => i > 0 && tags[i - 1]! >= tag)) invalid();
      return { kind, repository_id: repository(v.repository_id), parent: positive(v.parent), issue: positive(v.issue), tag_hashes: tags };
    }
    case 'merge': {
      const v = fields('pr', 'merged_at');
      return { kind, repository_id: repository(v.repository_id), parent: positive(v.parent), pr: positive(v.pr), merged_at: timestamp(v.merged_at) };
    }
    case 'wait': {
      const v = fields('target_kind', 'target_number', 'category', 'id', 'created_at');
      const target_kind = d.oneOf(v.target_kind, ['parent', 'issue', 'pull_request', 'question'] as const, 'target');
      const parent = d.nullable(v.parent, positive);
      const target_number = d.nullable(v.target_number, positive);
      if ((target_kind === 'question') !== (parent === null) || (parent !== null && target_number === null)
        || (target_kind === 'parent' && parent !== target_number)) invalid();
      const category = target_kind === 'question' ? d.oneOf(v.category, QUESTION_BOUNDARIES, 'boundary')
        : d.oneOf(v.category, ownerCategories, 'category');
      return { kind, repository_id: repository(v.repository_id), parent, target_kind, target_number, category, id: digest(v.id),
        created_at: timestamp(v.created_at) ?? invalid() };
    }
    default: return invalid();
  }
}
