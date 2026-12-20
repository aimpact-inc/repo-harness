import { fromMarkdown } from 'mdast-util-from-markdown';
import { canonicalize } from '../../evidence/canonical-json';
import { sha256Hex } from '../../evidence/sha256';
import {
  BbsError, bounded, count, d, epochId, freshness, invalid, list, MAX_EVENTS, MAX_PARENTS, MAX_ROWS, MAX_TAGS,
  operatorId, positive, readParents, readRow, repository, rowKey, timestamp,
  type BbsEventV1, type BbsJournalV1, type BbsObservationV1, type BbsParentV1, type BbsRowV1,
} from './contract';

function normalizeTag(value: string): string {
  const tag = value.trim().normalize('NFKC').toLowerCase();
  return /^[\p{L}\p{N}][\p{L}\p{N}._+-]{0,63}$/u.test(tag) ? tag : '';
}

/** Only the issue-body producer reads this field. Missing bodies never enter this function. */
export function projectBbsTags(body: string): readonly string[] {
  if (body.length > 65536) throw new BbsError('bbs_limit');
  if (!/^tags:/imu.test(body)) return [];
  // A fenced example or a quoted reply is not a declaration. Reject the entire field on ambiguity.
  const lines = body.split(/\r\n?|\n/u);
  let tags: string[] | undefined;
  for (const node of fromMarkdown(body).children) {
    if (node.type !== 'paragraph' || !node.position) continue;
    for (let i = node.position.start.line - 1; i < node.position.end.line; i++) {
      const field = /^tags:[ \t]*(.*)$/iu.exec(lines[i]!);
      if (!field) continue;
      if (tags || !field[1]!.trim()) return [];
      tags = field[1]!.trim().split(/[ \t]*,[ \t]*|[ \t]+/u).map(normalizeTag);
      if (tags.length > MAX_TAGS || tags.includes('')) return [];
    }
  }
  return [...new Set(tags)].sort();
}

export function tagHashes(tags: readonly string[]): string[] {
  const normalized = new Set(bounded(tags, MAX_TAGS).map(value => {
    if (typeof value !== 'string' || value.length > 128) invalid();
    return normalizeTag(value) || invalid();
  }));
  return [...normalized].map(tag => sha256Hex(tag)).sort();
}

export function createBbsJournal(repository_id: string, epoch: string): BbsJournalV1 {
  return { protocol: 1, repository_id: repository(repository_id), epoch: epochId(epoch), floor: 0,
    base: [], events: [], operator_repository_id: null, parents: [] };
}

export function currentRows(journal: BbsJournalV1, cut = journal.floor + journal.events.length): Map<string, BbsRowV1> {
  const rows = new Map(journal.base.map(row => [rowKey(row), row]));
  for (const event of journal.events) {
    if (event.seq > cut) break;
    if (event.row === null) rows.delete(event.key);
    else rows.set(event.key, event.row);
  }
  return rows;
}

/** Scope first, then numeric subject. Stable across machines, reads and compaction. */
export function compareRows(a: BbsRowV1, b: BbsRowV1): number {
  const subject = (row: BbsRowV1) => row.kind === 'issue' ? row.issue : row.kind === 'merge' ? row.pr
    : row.kind === 'wait' ? row.target_number ?? 0 : 0;
  const order = { local: 0, watch: 1, wait: 2, issue: 3, merge: 4 };
  return a.repository_id.length - b.repository_id.length || compare(a.repository_id, b.repository_id)
    || (a.parent ?? 0) - (b.parent ?? 0) || order[a.kind] - order[b.kind]
    || subject(a) - subject(b) || compare(rowKey(a), rowKey(b));
}

export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function same(a: BbsRowV1 | undefined, b: BbsRowV1): boolean {
  return a !== undefined && canonicalize(a) === canonicalize(b);
}

export function decodeBbsJournal(value: unknown, repository_id: string): BbsJournalV1 {
  const v = d.obj(value, ['protocol', 'repository_id', 'epoch', 'floor', 'base', 'events', 'operator_repository_id', 'parents'], 'journal');
  if (v.protocol !== 1 || v.repository_id !== repository(repository_id)) invalid();
  const floor = count(v.floor);
  const parents = readParents(v.parents);
  const operator_repository_id = d.nullable(v.operator_repository_id, operatorId);
  const scopes = new Set(parents.map(parent => parent.parent));
  const read = (raw: unknown) => {
    const row = readRow(raw);
    if (row.repository_id !== repository_id || (row.parent !== null && !scopes.has(row.parent))) invalid();
    return row;
  };
  const base = list(v.base, MAX_ROWS).map(read);
  const rows = new Map(base.map(row => [rowKey(row), row]));
  if (base.length !== rows.size || base.length > floor) invalid();
  const events = list(v.events, MAX_EVENTS).map((raw, index) => {
    const e = d.obj(raw, ['seq', 'key', 'row'], 'event');
    const seq = positive(e.seq);
    if (seq !== floor + index + 1 || typeof e.key !== 'string') invalid();
    const row = d.nullable(e.row, read);
    if (row === null) {
      const prior = rows.get(e.key);
      if (!prior || prior.kind === 'watch' || prior.kind === 'local') invalid();
      rows.delete(e.key);
    } else {
      if (e.key !== rowKey(row) || same(rows.get(e.key), row)) invalid();
      rows.set(e.key, row);
    }
    return { seq, key: e.key, row };
  });
  const watches = new Set([...rows.values()].filter(row => row.kind === 'watch' || row.kind === 'local').map(row => row.parent));
  if ((parents.length === 0) !== (operator_repository_id === null)
    || (parents.length === 0 && (floor !== 0 || events.length !== 0))
    || (parents.length > 0 && watches.size !== parents.length + 1)
    || rows.size > MAX_ROWS) invalid();
  return { protocol: 1, repository_id, epoch: epochId(v.epoch), floor, base, events, operator_repository_id, parents };
}

function projectObservation(input: BbsObservationV1, previous: ReadonlyMap<string, BbsRowV1>): Map<string, BbsRowV1> {
  const { repository_id, parent, board, facts, counts, questions } = input;
  const projected = new Map<string, BbsRowV1>();
  const put = (candidate: BbsRowV1) => {
    const row = readRow(candidate);
    const key = rowKey(row);
    if (projected.has(key)) invalid();
    projected.set(key, row);
  };
  const complete = board !== null && input.freshness === 'fresh';
  const closed = new Set<number>();
  const watch = {
    kind: 'watch', repository_id, parent, next_check_at: input.next_check_at,
    issues_complete: complete && facts?.issues_complete === true,
    waits_complete: complete && facts?.waits_complete === true,
    merges_complete: complete && facts?.merges_complete === true,
  } as const;
  put(watch);
  if (board) {
    const tags = new Map(bounded(facts?.issues ?? [], MAX_ROWS).map(entry => [positive(entry.issue), entry.tags]));
    if (tags.size !== (facts?.issues.length ?? 0)) invalid();
    for (const item of bounded(board.items, MAX_ROWS)) {
      if (item.state !== 'open') {
        closed.add(item.number);
        continue;
      }
      const hints = tags.get(item.number);
      put({ kind: 'issue', repository_id, parent, issue: item.number, tag_hashes: hints == null ? null : tagHashes(hints) });
    }
    for (const pr of bounded(board.pull_requests, MAX_ROWS)) {
      // BoardV1 contains only linked PRs. The Board producer owns the link rule.
      if (pr.state === 'merged') put({ kind: 'merge', repository_id, parent, pr: pr.number, merged_at: pr.merged_at });
    }
    for (const wait of bounded(facts?.owner_waits ?? [], MAX_ROWS)) {
      if (wait.parent !== parent) invalid();
      const { target_kind, target_number, category } = wait;
      put({ kind: 'wait', repository_id, parent, target_kind, target_number, category,
        id: sha256Hex(canonicalize([target_kind, target_number, category, wait.url])) });
    }
  }
  put({ kind: 'local', repository_id, parent: null, questions_observed: questions !== null,
    unread: counts?.unread ?? null, active_assignments: counts?.active_assignments ?? null, held_slots: counts?.held_slots ?? null });
  for (const question of bounded(questions ?? [], MAX_ROWS)) {
    if (question.repository_id !== repository_id) invalid();
    if (question.state !== 'open') continue;
    put({ kind: 'wait', repository_id, parent: null, target_kind: 'question', target_number: question.issue,
      category: question.boundary, id: sha256Hex(question.question_id) });
  }
  // Only the owner of a complete set can prove absence. A sibling parent never replaces this set.
  for (const [key, row] of previous) {
    if (projected.has(key)) continue;
    const remove = row.parent === null ? questions !== null : row.parent === parent && (
      (row.kind === 'wait' && watch.waits_complete)
      || (row.kind === 'merge' && watch.merges_complete)
      || (row.kind === 'issue' && (watch.issues_complete || (complete && closed.has(row.issue))))
    );
    if (remove) continue;
    // An incomplete read cannot close an absent child or offer its old tags as a current candidate.
    projected.set(key, complete && row.parent === parent && row.kind === 'issue' ? { ...row, tag_hashes: null } : row);
  }
  return projected;
}

export interface BbsRetention {
  /** Parents with an attached observer in this repository. A stale parent can be active. */
  readonly activeParents: ReadonlySet<number>;
  /** An unused epoch. The journal takes it only when a scope retires. */
  readonly epoch: string;
}

/** The oldest inactive scopes to remove, or null when the active scopes alone exceed a limit. */
function retiredScopes(
  parents: readonly BbsParentV1[], rows: ReadonlyMap<string, BbsRowV1>, protectedParents: ReadonlySet<number>,
): ReadonlySet<number> | null {
  const sizes = new Map<number | null, number>();
  for (const { parent } of rows.values()) sizes.set(parent, (sizes.get(parent) ?? 0) + 1);
  const retired = new Set<number>();
  let size = rows.size;
  const oldest = parents.filter(p => !protectedParents.has(p.parent))
    .sort((a, b) => compare(a.observed_at ?? '', b.observed_at ?? '') || a.parent - b.parent);
  for (const { parent } of oldest) {
    retired.add(parent);
    size -= sizes.get(parent) ?? 0;
    if (parents.length - retired.size <= MAX_PARENTS && size <= MAX_ROWS) return retired;
  }
  return null;
}

/**
 * One repository journal. The base is the exact state after floor, so any retained cut can be replayed.
 * Without retention, a full journal refuses the observation. With it, a full journal retires inactive scopes.
 */
export function observeBbs(journal: BbsJournalV1, input: BbsObservationV1, retention?: BbsRetention): BbsJournalV1 {
  const { board, parent, repository_id } = input;
  if (journal.repository_id !== repository_id || (board === null && input.facts !== null)
    || (board && (board.parent.number !== parent || board.parent.repository !== undefined))) invalid();
  const prior = journal.parents.find(p => p.parent === parent);
  const observed_at = board ? timestamp(board.observed_at) : prior?.observed_at ?? null;
  if (board && (!observed_at || (prior?.observed_at && observed_at < prior.observed_at))) invalid();
  const parents = [...journal.parents.filter(p => p.parent !== parent), {
    parent: positive(parent), observed_at, freshness: freshness(board ? input.freshness : 'unknown'),
  }].sort((a, b) => a.parent - b.parent);
  const operator_repository_id = operatorId(input.operator_repository_id);
  const before = currentRows(journal);
  const after = projectObservation(input, before);
  const changes = [...before.values()].filter(row => !after.has(rowKey(row)));
  for (const [key, row] of after) if (!same(before.get(key), row)) changes.push(row);
  const events: BbsEventV1[] = [...journal.events];
  for (const change of changes.sort(compareRows)) {
    const key = rowKey(change);
    events.push({ seq: positive(journal.floor + events.length + 1), key, row: after.get(key) ?? null });
  }
  if (parents.length <= MAX_PARENTS && after.size <= MAX_ROWS) {
    const floor = journal.floor + Math.max(0, events.length - MAX_EVENTS);
    const base = floor === journal.floor ? journal.base
      : [...currentRows({ ...journal, events }, floor).values()].sort(compareRows);
    return { ...journal, parents, operator_repository_id,
      floor, base: bounded(base, MAX_ROWS), events: events.slice(floor - journal.floor) };
  }
  const retired = retention ? retiredScopes(parents, after, new Set([...retention.activeParents, parent])) : null;
  if (!retention || !retired) throw new BbsError('bbs_limit');
  const epoch = epochId(retention.epoch);
  if (epoch === journal.epoch) invalid();
  // No event can remove a watch, so no earlier cursor can replay a retirement. The new epoch expires them all.
  return { ...journal, epoch, operator_repository_id, parents: parents.filter(p => !retired.has(p.parent)),
    floor: journal.floor + events.length, events: [],
    base: [...after.values()].filter(row => row.parent === null || !retired.has(row.parent)).sort(compareRows) };
}
