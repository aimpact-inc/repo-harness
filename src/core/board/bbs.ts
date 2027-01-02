import { decodeFactoryLive } from './bbs/factory';
export type { FactoryLiveV1, FactoryRepositoryV1, FactoryWorkerV1, FactoryPmV1 } from './bbs/factory';
import {
  BbsError, bounded, count, d, freshness, invalid, list, MAX_MERGES, MAX_REPOSITORIES, MAX_SUGGESTIONS, MAX_TAGS,
  MAX_WAITS, operatorId, positive, readCounts, readParents, readRow, repository, rowKey, timestamp,
  type BbsCardV1, type BbsHomeV1, type BbsJournalV1, type BbsMatchV1, type BbsMergeV1, type BbsWaitV1,
} from './bbs/contract';
import { boardFreshness } from './bbs/context';
import { compare, compareRows, currentRows, tagHashes } from './bbs/journal';

export { BbsError };
export type {
  BbsCardV1, BbsContextV1, BbsCountsV1, BbsEventV1, BbsFreshness, BbsHomeV1, BbsJournalV1, BbsMatchV1, BbsMergeV1,
  BbsObservationV1, BbsParentFactsV1, BbsParentV1, BbsRowV1, BbsWaitV1,
} from './bbs/contract';
export { bbsContext, decodeBbsContext, formatBbsContext } from './bbs/context';
export { createBbsJournal, decodeBbsJournal, observeBbs, projectBbsTags } from './bbs/journal';
export type { BbsRetention } from './bbs/journal';

type Suggestion = BbsMatchV1['suggestions'][number];
const byScore = (a: Suggestion, b: Suggestion) => b.matches - a.matches || a.parent - b.parent || a.issue - b.issue;

/** Only explicit tags enter this query. A suggestion identifies an issue, never a mailbox destination. */
export function bbsMatch(journal: BbsJournalV1, tags: readonly string[]): BbsMatchV1 {
  const wanted = new Set(tagHashes(tags));
  const visible = new Set(journal.parents.filter(p => p.freshness === 'fresh').map(p => p.parent));
  const suggestions: Suggestion[] = [];
  for (const row of currentRows(journal).values()) {
    if (row.kind !== 'issue' || row.tag_hashes === null || !visible.has(row.parent)) continue;
    const matches = row.tag_hashes.filter(hash => wanted.has(hash)).length;
    if (matches) suggestions.push({ parent: row.parent, issue: row.issue, matches });
  }
  return { repository_id: journal.repository_id, freshness: boardFreshness(journal.parents), judgment_required: true,
    suggestions: suggestions.sort(byScore).slice(0, MAX_SUGGESTIONS) };
}

export function decodeBbsMatch(value: unknown): BbsMatchV1 {
  const v = d.obj(value, ['repository_id', 'freshness', 'judgment_required', 'suggestions'], 'match');
  if (v.judgment_required !== true) invalid();
  const seen = new Set<string>();
  const suggestions = list(v.suggestions, MAX_SUGGESTIONS).map(raw => {
    const s = d.obj(raw, ['parent', 'issue', 'matches'], 'suggestion');
    const parent = positive(s.parent);
    const issue = positive(s.issue);
    const matches = positive(s.matches);
    const key = `${parent}:${issue}`;
    if (parent === issue || seen.has(key) || matches > MAX_TAGS) invalid();
    seen.add(key);
    return { parent, issue, matches };
  });
  if (suggestions.some((item, i) => i > 0 && byScore(suggestions[i - 1]!, item) > 0)) invalid();
  return { repository_id: repository(v.repository_id), freshness: freshness(v.freshness), judgment_required: true, suggestions };
}

function nextCheck(rows: readonly { readonly next_check_at: string | null }[]): string | null {
  let first: string | null = null;
  for (const { next_check_at } of rows) if (next_check_at && (!first || next_check_at < first)) first = next_check_at;
  return first;
}

/** The owner reads the oldest wait of all repositories first. This is the one order of the waits. */
const byCreatedAt = (a: BbsWaitV1, b: BbsWaitV1) => compare(a.created_at, b.created_at) || compareRows(a, b);
const byMergedAt = (a: BbsMergeV1, b: BbsMergeV1) => compare(b.merged_at ?? '', a.merged_at ?? '') || compareRows(a, b);

function home(repositories: BbsCardV1[], waits: BbsWaitV1[], merges: BbsMergeV1[]): BbsHomeV1 {
  const scopes = new Map(repositories.map(card => [card.repository_id, new Set(card.parents.map(p => p.parent))]));
  const operators = new Set(repositories.map(card => card.operator_repository_id));
  if (scopes.size !== repositories.length || operators.size !== repositories.length) invalid();
  const seen = new Set<string>();
  for (const row of [...waits, ...merges]) {
    const scope = scopes.get(row.repository_id);
    if (!scope || (row.parent !== null && !scope.has(row.parent)) || seen.has(rowKey(row))) invalid();
    seen.add(rowKey(row));
  }
  for (const card of repositories) {
    if (card.owner_waits !== null && card.owner_waits !== waits.filter(row => row.repository_id === card.repository_id).length) invalid();
  }
  const partial = repositories.some(card => card.owner_waits === null);
  const status = `${repositories.length} repositories, ${waits.length} ${partial ? 'known ' : ''}owner waits`;
  repositories.sort((a, b) => a.repository_id.length - b.repository_id.length || compare(a.repository_id, b.repository_id));
  const result = { status, repositories, owner_waits: waits.sort(byCreatedAt),
    recent_merges: merges.sort(byMergedAt).slice(0, MAX_MERGES), next_check_at: nextCheck(repositories) };
  // Leave headroom for the transport envelope in the client's 1 MiB buffer.
  if (new TextEncoder().encode(JSON.stringify(result)).length > 512 * 1024) throw new BbsError('bbs_limit');
  return result;
}

export function bbsHome(journals: readonly BbsJournalV1[]): BbsHomeV1 {
  const waits: BbsWaitV1[] = [];
  const merges: BbsMergeV1[] = [];
  const cards = bounded(journals, MAX_REPOSITORIES).map(journal => {
    const { repository_id, operator_repository_id, parents } = journal;
    if (!operator_repository_id) invalid();
    const rows = [...currentRows(journal).values()];
    const local = rows.find(row => row.kind === 'local');
    const watches = rows.filter(row => row.kind === 'watch');
    // A stale or unknown parent keeps its rows, but its schedule proves no future check.
    const fresh = new Set(parents.filter(p => p.freshness === 'fresh').map(p => p.parent));
    const before = waits.length;
    const issues = new Set<number>();
    for (const row of rows) {
      if (row.kind === 'wait' && waits.push(row) > MAX_WAITS) throw new BbsError('bbs_limit');
      if (row.kind === 'issue') issues.add(row.issue);
    }
    merges.push(...rows.filter(row => row.kind === 'merge').sort(byMergedAt).slice(0, MAX_MERGES));
    return {
      repository_id, operator_repository_id, freshness: boardFreshness(parents), parents,
      unread: local?.unread ?? null, active_assignments: local?.active_assignments ?? null, held_slots: local?.held_slots ?? null,
      open_issues: watches.every(w => w.issues_complete) ? issues.size : null,
      owner_waits: local?.questions_observed && watches.every(w => w.waits_complete) ? waits.length - before : null,
      next_check_at: nextCheck(watches.filter(w => fresh.has(w.parent))),
    };
  });
  return home(cards, waits, merges);
}

export function decodeBbsHome(value: unknown): BbsHomeV1 {
  const keys = ['status', 'repositories', 'owner_waits', 'recent_merges', 'next_check_at'];
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, 'factory')) keys.push('factory');
  const v = d.obj(value, keys, 'home');
  const cards = list(v.repositories, MAX_REPOSITORIES).map(item => {
    const card = d.obj(item, ['repository_id', 'operator_repository_id', 'freshness', 'parents', 'unread', 'active_assignments',
      'held_slots', 'open_issues', 'owner_waits', 'next_check_at'], 'card');
    const parents = readParents(card.parents);
    if (!parents.length || card.freshness !== boardFreshness(parents)) invalid();
    return { repository_id: repository(card.repository_id), operator_repository_id: operatorId(card.operator_repository_id),
      freshness: freshness(card.freshness), parents, ...readCounts(card), open_issues: d.nullable(card.open_issues, count),
      owner_waits: d.nullable(card.owner_waits, count), next_check_at: timestamp(card.next_check_at) };
  });
  const waits = list(v.owner_waits, MAX_WAITS).map(raw => {
    const row = readRow(raw);
    return row.kind === 'wait' ? row : invalid();
  });
  const merges = list(v.recent_merges, MAX_MERGES).map(raw => {
    const row = readRow(raw);
    return row.kind === 'merge' ? row : invalid();
  });
  const result = home(cards, waits, merges);
  if (v.status !== result.status || v.next_check_at !== result.next_check_at) invalid();
  if (!Object.hasOwn(v, 'factory')) return result;
  const factory = decodeFactoryLive(v.factory);
  const byRepo = new Map(cards.map(card => [card.repository_id, card.operator_repository_id]));
  const byOperator = new Map(cards.map(card => [card.operator_repository_id, card.repository_id]));
  if (factory.repositories.some(row =>
    (row.repository_id !== null && byRepo.has(row.repository_id) && byRepo.get(row.repository_id) !== row.operator_repository_id)
    || (byOperator.has(row.operator_repository_id) && byOperator.get(row.operator_repository_id) !== row.repository_id),
  )) invalid();
  return { ...result, factory };
}
