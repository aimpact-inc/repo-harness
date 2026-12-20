import {
  BbsError, count, d, epochId, freshness, invalid, list, MAX_RECORDS, MAX_TAGS,
  positive, readRow, repository, type BbsContextV1, type BbsJournalV1, type BbsParentV1, type BbsRowV1,
} from './contract';
import { compareRows, currentRows } from './journal';

export function boardFreshness(parents: readonly BbsParentV1[]): BbsContextV1['freshness'] {
  if (!parents.length || parents.some(p => p.freshness === 'unknown')) return 'unknown';
  return parents.some(p => p.freshness === 'stale') ? 'stale' : 'fresh';
}

function cursorParts(cursor: unknown, repository_id: string) {
  if (typeof cursor !== 'string' || cursor.length > 128) throw new BbsError('bbs_cursor_invalid');
  const [version, repo, epoch, cutText, offsetText, extra] = cursor.split('.');
  const cut = Number(cutText);
  const offset = offsetText === undefined ? 0 : Number(offsetText);
  if (version !== 'v1' || repo !== repository_id || extra !== undefined
    || !Number.isSafeInteger(cut) || cut < 0 || String(cut) !== cutText
    || (offsetText !== undefined && (!Number.isSafeInteger(offset) || offset <= 0
      || String(offset) !== offsetText || offset % MAX_RECORDS !== 0))) throw new BbsError('bbs_cursor_invalid');
  try {
    return { epoch: epochId(epoch), cut, offset };
  } catch {
    throw new BbsError('bbs_cursor_invalid');
  }
}

function line(seq: number | null, row: BbsRowV1): string {
  if (row.kind !== 'issue') return JSON.stringify({ seq, row });
  const { tag_hashes, ...issue } = row;
  return JSON.stringify({ seq, row: { ...issue, tag_count: tag_hashes?.length ?? null } });
}

/** A base cursor pins a cut and an offset. A delta cursor advances only past events in the returned page. */
export function bbsContext(journal: BbsJournalV1, since?: string): BbsContextV1 {
  const { repository_id, epoch, floor, events } = journal;
  const head = floor + events.length;
  const resume = since === undefined ? { epoch, cut: head, offset: 0 } : cursorParts(since, repository_id);
  if (resume.epoch !== epoch || resume.cut < floor) throw new BbsError('bbs_cursor_expired');
  if (resume.cut > head) throw new BbsError('bbs_cursor_invalid');
  const { cut, offset } = resume;
  const prefix = `v1.${repository_id}.${epoch}.`;
  const common = { repository_id, freshness: boardFreshness(journal.parents) };
  if (since === undefined || offset > 0) {
    const base = [...currentRows(journal, cut).values()].sort(compareRows);
    if (offset && offset >= base.length) throw new BbsError('bbs_cursor_invalid');
    const records = base.slice(offset, offset + MAX_RECORDS).map(row => line(null, row));
    const end = offset + records.length;
    const cursor = prefix + cut + (end < base.length ? `.${end}` : '');
    return { ...common, records, cursor, more: end < base.length || cut < head };
  }
  const records = events.slice(cut - floor, cut - floor + MAX_RECORDS).map(({ seq, key, row }) =>
    row === null ? JSON.stringify({ seq, removed: key }) : line(seq, row));
  const end = cut + records.length;
  return { ...common, records, cursor: prefix + end, more: end < head };
}

export function formatBbsContext(page: BbsContextV1): string {
  return [...page.records, `cursor=${page.cursor} more=${page.more} freshness=${page.freshness}`].join('\n');
}

function readLine(raw: unknown, repository_id: string): { seq: number | null; text: string } {
  if (typeof raw !== 'string' || raw.length > 512) invalid();
  let record: unknown;
  try { record = JSON.parse(raw); } catch { return invalid(); }
  const removed = (record as { removed?: unknown } | null)?.removed;
  if (removed !== undefined) {
    const seq = positive(d.obj(record, ['seq', 'removed'], 'tombstone').seq);
    if (typeof removed !== 'string' || !removed.startsWith(`${repository_id}:`)
      || !/^[1-9]\d{0,19}:(?:[1-9]\d{0,15}:(?:issue|merge):[1-9]\d{0,15}|(?:0|[1-9]\d{0,15}):wait:[a-f0-9]{64})$/u.test(removed)) invalid();
    return { seq, text: JSON.stringify({ seq, removed }) };
  }
  const v = d.obj(record, ['seq', 'row'], 'record');
  const seq = d.nullable(v.seq, positive);
  if ((v.row as { kind?: unknown } | null)?.kind === 'issue') {
    const item = d.obj(v.row, ['kind', 'repository_id', 'parent', 'issue', 'tag_count'], 'issue');
    const tag_count = d.nullable(item.tag_count, count);
    if (item.repository_id !== repository_id || item.parent === item.issue || (tag_count !== null && tag_count > MAX_TAGS)) invalid();
    return { seq, text: JSON.stringify({ seq, row: { kind: 'issue', repository_id, parent: positive(item.parent),
      issue: positive(item.issue), tag_count } }) };
  }
  const row = readRow(v.row);
  if (row.repository_id !== repository_id) invalid();
  return { seq, text: line(seq, row) };
}

export function decodeBbsContext(value: unknown): BbsContextV1 {
  const v = d.obj(value, ['repository_id', 'freshness', 'cursor', 'more', 'records'], 'context');
  const repository_id = repository(v.repository_id);
  if (typeof v.cursor !== 'string') invalid();
  const { cut, offset } = cursorParts(v.cursor, repository_id);
  const records = list(v.records, MAX_RECORDS).map(raw => readLine(raw, repository_id));
  const base = offset > 0 || records[0]?.seq === null;
  if (offset && (!v.more || records.length !== MAX_RECORDS)) invalid();
  if (records.some(({ seq }, i) => seq !== (base ? null : cut - records.length + i + 1))) invalid();
  return { repository_id, freshness: freshness(v.freshness), cursor: v.cursor, more: d.bool(v.more, 'more'),
    records: records.map(record => record.text) };
}
