import { describe, expect, test } from 'bun:test';
import {
  bbsContext, bbsHome, bbsMatch, createBbsJournal, decodeBbsContext, decodeBbsHome, decodeBbsJournal, decodeBbsMatch,
  formatBbsContext, observeBbs, projectBbsTags, type BbsJournalV1, type BbsObservationV1, type BbsParentFactsV1,
} from '../src/core/board/bbs';
import { BOARD_KIND, BOARD_PROTOCOL, type BoardItemV1, type BoardPullRequestV1, type BoardV1 } from '../src/core/board/board-contract';

const repo = '9007199254740993';
const operator = 'repo_0123456789abcdef';
const now = '2026-12-20T01:00:00.000Z';
const later = '2026-12-20T03:00:00.000Z';
const privateText = 'private-text';
const url = 'https://example.org/private-text';
const empty = () => createBbsJournal(repo, 'epoch-1');
const restart = (journal: BbsJournalV1) => decodeBbsJournal(JSON.parse(JSON.stringify(journal)), journal.repository_id);
const numbers = (size: number) => Array.from({ length: size }, (_, i) => i + 1);

function issue(number: number): BoardItemV1 {
  return {
    number, title: privateText, url, state: 'open', labels: ['label-only'], milestone: null, tier: null,
    blocked_by: [], claim: { status: 'none' }, claim_status: { status_kind: 'none' }, writer_completion: null,
    open_questions: { status: 'observed', questions: [] }, pull_requests: [], merge_hold: { status: 'none' },
  };
}

function board(issues: readonly number[], parent = 10000): BoardV1 {
  return {
    protocol: BOARD_PROTOCOL, kind: BOARD_KIND, observed_at: now, repository: 'org/repo', default_branch: 'main',
    acceptance_merge: 'unknown', parent: issue(parent), plan: { status: 'absent', truncated: false }, merge_hold: { status: 'none' },
    items: issues.map(issue), pull_requests: [], path_owners: { status: 'observed', owners: [] },
    execution: { status: 'unavailable', reason: privateText },
    daily_run: { status: 'unavailable', reason: privateText },
    tooling: { hc: { status: 'unavailable', reason: privateText }, herdr_app: { status: 'not_pinned' } },
  };
}

function merged(number: number, merged_at: string): BoardPullRequestV1 {
  return {
    number, merged_at, state: 'merged', url, is_draft: false, base_ref: 'main', base_sha: 'a'.repeat(40),
    head_ref: privateText, head_sha: 'b'.repeat(40), head_committed_at: now, closes: [1], refs: [],
    files: ['/private/path'], body: privateText, cleared_hazard_paths: [], required_check: { status: 'unavailable', reason: privateText },
    acceptance: { status: 'not_accepted' }, review_fail: null, review_records: { status: 'unknown', reason: 'comments_truncated' },
    open_questions: { status: 'unknown' }, merge_readiness: null, merge_readiness_observed_at: null, tier: null, dual_review: false,
    second_review: 'not_required', gatekeeper_review: 'none', writer_models: [], writer_family: null, merge_hold: { status: 'none' },
  };
}

const complete: BbsParentFactsV1 = { issues: [], owner_waits: [], issues_complete: true, waits_complete: true, merges_complete: true };
function sample(issues: readonly number[], overrides: Partial<BbsObservationV1> = {}): BbsObservationV1 {
  return { repository_id: repo, operator_repository_id: operator, parent: 10000, board: board(issues),
    freshness: 'fresh', counts: null, next_check_at: null, questions: [], facts: complete, ...overrides };
}

const scope = (parent: number, issues: readonly number[]) => sample(issues, { parent,
  board: { ...board(issues, parent), observed_at: new Date(Date.parse(now) + parent * 1000).toISOString() } });
const detach = (journal: BbsJournalV1): BbsJournalV1 => ({ ...journal,
  parents: journal.parents.map(parent => ({ ...parent, freshness: 'stale' })) });
const retain = (active: readonly number[]) => ({ activeParents: new Set(active), epoch: 'epoch-2' });

describe('BBS journal and context', () => {
  test('resumes after event 19 across a restart and returns exactly 20 through 26', () => {
    const initial = empty();
    const start = bbsContext(initial).cursor;
    const first = observeBbs(initial, sample(numbers(23)));
    expect(first.events).toHaveLength(25);
    const page = bbsContext(first, start);
    expect(page.more).toBeTrue();
    expect(page.records.map(record => JSON.parse(record).seq)).toEqual(numbers(19));
    expect(formatBbsContext(page).split('\n')).toHaveLength(20);
    expect(decodeBbsContext(JSON.parse(JSON.stringify(page)))).toEqual(page);
    const next = observeBbs(restart(first), sample(numbers(24)));
    const tail = bbsContext(next, page.cursor);
    expect(tail.records.map(record => JSON.parse(record).seq)).toEqual([20, 21, 22, 23, 24, 25, 26]);
    expect(tail.more).toBeFalse();
    expect(bbsContext(next, tail.cursor).records).toEqual([]);
    expect(initial.events).toEqual([]);
  });

  test('finishes the pinned cold cut before replaying edits, a removal and an insertion', () => {
    const initial = observeBbs(empty(), sample(numbers(25)));
    const head = bbsContext(initial);
    const changed = observeBbs(restart(initial), sample([...numbers(24), 26], {
      facts: { ...complete, issues: [{ issue: 22, tags: ['blue'] }] },
    }));
    const second = bbsContext(changed, head.cursor);
    const base = [...head.records, ...second.records].map(line => JSON.parse(line).row).filter(row => row.kind === 'issue');
    expect(base.map(row => row.issue)).toEqual(numbers(25));
    expect(base[21].tag_count).toBeNull();
    expect(second.more).toBeTrue();
    const delta = bbsContext(changed, second.cursor);
    expect(delta.records.map(line => JSON.parse(line).row?.issue ?? JSON.parse(line).removed))
      .toEqual([22, `${repo}:10000:issue:25`, 26]);
    expect(decodeBbsContext(delta)).toEqual(delta);
    expect(delta.more).toBeFalse();
  });

  test('rejects foreign, malformed, future, replaced and compacted cursors without silently restarting', () => {
    const fresh = empty();
    const cursor = bbsContext(fresh).cursor;
    const compacted = restart(observeBbs(fresh, sample(numbers(2050))));
    expect(compacted.floor).toBeGreaterThan(0);
    expect(compacted.base.length + compacted.events.length).toBe(2052);
    expect(bbsContext(compacted).records).toHaveLength(19);
    expect(() => bbsContext(compacted, cursor)).toThrow('bbs_cursor_expired');
    expect(() => bbsContext(createBbsJournal(repo, 'epoch-2'), cursor)).toThrow('bbs_cursor_expired');
    expect(() => bbsContext(createBbsJournal('2', 'epoch-1'), cursor)).toThrow('bbs_cursor_invalid');
    expect(() => bbsContext(fresh, 'bad\nvalue')).toThrow('bbs_cursor_invalid');
    expect(() => bbsContext(fresh, bbsContext(observeBbs(fresh, sample([]))).cursor)).toThrow('bbs_cursor_invalid');
  });

  test('ignores refresh noise, retains other parents and removes only proven absences', () => {
    const first = observeBbs(empty(), sample([2, 1]));
    const again = observeBbs(restart(first), sample([1, 2], { board: { ...board([1, 2]), observed_at: later } }));
    expect(again.events).toEqual(first.events);
    expect(again.parents[0]!.observed_at).toBe(later);
    const sibling = observeBbs(again, sample([1], { parent: 12, board: board([1], 12) }));
    const unknown = observeBbs(sibling, sample([], { board: null, facts: null, freshness: 'unknown', questions: null }));
    expect(unknown.events.filter(event => !event.row)).toEqual([]);
    expect(bbsHome([unknown]).repositories[0]).toMatchObject({ open_issues: null, owner_waits: null, freshness: 'unknown' });
    const recovered = observeBbs(unknown, sample([], { board: { ...board([]), observed_at: later } }));
    expect(recovered.events.filter(event => !event.row).map(event => event.key))
      .toEqual([`${repo}:10000:issue:1`, `${repo}:10000:issue:2`]);
    expect(bbsHome([recovered]).repositories[0]!.open_issues).toBe(1);
  });

  test('retires the oldest inactive parent at the parent limit, never an active stale one', () => {
    let full = empty();
    for (const parent of numbers(128)) full = observeBbs(full, scope(parent, [5000 + parent]));
    full = detach(full);
    const cursor = bbsContext(full).cursor;
    const spare = retain(numbers(128));
    expect(observeBbs(full, scope(128, [5128]), spare)).toEqual(observeBbs(full, scope(128, [5128])));
    expect(() => observeBbs(full, scope(129, []))).toThrow('bbs_limit');
    expect(() => observeBbs(full, scope(129, []), spare)).toThrow('bbs_limit');
    expect(() => observeBbs(full, scope(129, []), { ...retain([]), epoch: full.epoch })).toThrow('bbs_invalid');

    // Parent 1 is the oldest, but its observer is attached. The observed parent needs no entry.
    const next = observeBbs(full, scope(129, []), retain([1]));
    expect(restart(next)).toEqual(next);
    expect(next.parents.map(p => p.parent)).toEqual([1, ...numbers(129).slice(2)]);
    expect(next.parents[0]!.freshness).toBe('stale');
    expect(next.base.some(row => row.parent === 2)).toBeFalse();
    expect(next.base).toContainEqual({ kind: 'issue', repository_id: repo, parent: 3, issue: 5003, tag_hashes: null });
    expect(() => bbsContext(next, cursor)).toThrow('bbs_cursor_expired');

    const resumed = bbsContext(next).cursor.replace(/\.\d+$/u, '');
    const again = observeBbs(restart(next), scope(130, []), { ...retain([1]), epoch: 'epoch-3' });
    expect(again.parents.map(p => p.parent)).toEqual([1, ...numbers(130).slice(3)]);
    const tail = observeBbs(restart(next), scope(129, [7]), { ...retain([1]), epoch: 'epoch-3' });
    expect(tail.epoch).toBe('epoch-2');
    expect(bbsContext(tail, resumed).records.map(record => JSON.parse(record).row.issue)).toEqual([7]);
  });

  test('retires inactive rows only above the row limit and refuses an observation that cannot fit', () => {
    const issues = (size: number, first = 10001) => numbers(size).map(number => number + first - 1);
    const old = detach(observeBbs(empty(), scope(1, issues(4000))));
    const fits = observeBbs(old, scope(2, issues(4189)), retain([]));
    expect(bbsContext(fits).cursor).toStartWith(`v1.${repo}.epoch-1.`);
    expect(fits.parents).toHaveLength(2);
    expect(() => observeBbs(old, scope(2, issues(4190)))).toThrow('bbs_limit');
    expect(() => observeBbs(old, scope(2, issues(4190)), retain([1]))).toThrow('bbs_limit');
    const next = observeBbs(old, scope(2, issues(4190)), retain([]));
    expect(restart(next)).toEqual(next);
    expect([next.parents.map(p => p.parent), next.base.length, next.epoch]).toEqual([[2], 4192, 'epoch-2']);

    expect(observeBbs(old, scope(2, issues(8190)), retain([])).base).toHaveLength(8192);
    expect(() => observeBbs(old, scope(2, issues(8191)), retain([]))).toThrow('bbs_limit');
  });
});

describe('BBS views', () => {
  test('scores exact normalized child tags only, requires judgment and exposes no text or destination', () => {
    const tags = projectBbsTags('Prose about labels\r\ntags: Mail, BLUE mail\r\n');
    expect(tags).toEqual(['blue', 'mail']);
    expect(projectBbsTags('tags: mail\ntags: another')).toEqual([]);
    expect(projectBbsTags('tags: mail, https://example.org')).toEqual([]);
    expect(projectBbsTags('> tags: reply\n\n```\ntags: example\n```')).toEqual([]);
    const facts = { ...complete, issues: [...numbers(8), 10000].map(issue => ({ issue, tags: issue === 6 ? tags : ['mail'] })) };
    const journal = observeBbs(empty(), sample(numbers(7), { facts }));
    const match = bbsMatch(journal, [' MAIL ', 'blue', 'mail']);
    expect(match).toEqual({ repository_id: repo, freshness: 'fresh', judgment_required: true,
      suggestions: [6, 1, 2, 3, 4].map(issue => ({ issue, parent: 10000, matches: issue === 6 ? 2 : 1 })) });
    expect(decodeBbsMatch(match)).toEqual(match);
    expect(bbsMatch(journal, ['label-only', 'secondary-source', 'mailer']).suggestions).toEqual([]);
    const partial = observeBbs(journal, sample([4], { facts: { ...facts, issues_complete: false } }));
    expect(bbsMatch(partial, ['mail']).suggestions.map(item => item.issue)).toEqual([4]);
    expect(partial.events.some(event => event.row === null)).toBeFalse();
    const closed = observeBbs(partial, sample([], { board: { ...board([]), items: [{ ...issue(4), state: 'closed' }] },
      facts: { ...facts, issues_complete: false } }));
    expect(bbsMatch(closed, ['mail']).suggestions).toEqual([]);
    expect(closed.events.at(-1)).toMatchObject({ key: `${repo}:10000:issue:4`, row: null });
    expect(JSON.stringify([journal, match, bbsContext(journal)])).not.toMatch(/mail|blue|private-text|label-only|secondary-source/u);
  });

  test('keeps local facts separate from board waits, orders merged PRs and chooses the first real deadline', () => {
    const facts: BbsParentFactsV1 = { ...complete, owner_waits: [{ parent: 10000, target_kind: 'issue', target_number: 1,
      category: 'owner_question', url, created_at: now }] };
    const questions = [{ repository_id: repo, question_id: privateText, issue: null, boundary: 'ordinary', state: 'open', created_at: now },
      { repository_id: repo, question_id: 'resolved', issue: 1, boundary: 'release', state: 'answered', created_at: now }] as const;
    const first = observeBbs(empty(), sample([1], { facts, questions, counts: { unread: 0, active_assignments: 2, held_slots: null },
      board: { ...board([1]), pull_requests: [merged(9, now)] }, next_check_at: later }));
    const other = observeBbs(createBbsJournal('2', 'other'), sample([1], {
      repository_id: '2', operator_repository_id: 'repo_1123456789abcdef', next_check_at: now,
      board: { ...board([1]), pull_requests: [merged(8, later)] },
    }));
    const view = bbsHome([first, other]);
    expect(view).toEqual(bbsHome([other, restart(first)]));
    expect(decodeBbsHome(view)).toEqual(view);
    const factory = { protocol: 2 as const, observed_at: now, repositories: [{ repository_id: repo, operator_repository_id: operator,
      pm: { state: 'queued' as const, observed_at: now }, workers: [], workers_observed_at: null }] };
    expect(decodeBbsHome({ ...view, factory })).toEqual({ ...view, factory });
    const extraFactory = {
      protocol: 2 as const, observed_at: now,
      repositories: [
        ...factory.repositories,
        { repository_id: `local-${'a'.repeat(64)}`, operator_repository_id: 'repo_aaaaaaaaaaaaaaaa', pm: { state: 'idle' as const, observed_at: now }, workers: [], workers_observed_at: now },
        { repository_id: null, operator_repository_id: 'repo_bbbbbbbbbbbbbbbb', pm: { state: 'unobserved' as const, observed_at: null }, workers: [], workers_observed_at: null },
      ],
    };
    expect(decodeBbsHome({ ...view, factory: extraFactory })).toEqual({ ...view, factory: extraFactory });
    expect(decodeBbsHome({ ...bbsHome([]), factory: { protocol: 2, observed_at: now, repositories: extraFactory.repositories.slice(1) } }).factory?.repositories).toHaveLength(2);
    expect(() => decodeBbsHome({ ...view, factory: { ...factory, repositories: [
      { ...factory.repositories[0], operator_repository_id: 'repo_ffffffffffffffff' },
    ] } })).toThrow('bbs_invalid');
    expect(() => decodeBbsHome({ ...view, factory: { ...factory, repositories: [
      { ...factory.repositories[0], repository_id: '999' },
    ] } })).toThrow('bbs_invalid');
    expect(view.repositories[1]).toMatchObject({ repository_id: repo, operator_repository_id: operator, unread: 0,
      held_slots: null, active_assignments: 2, owner_waits: 2, next_check_at: later });
    expect(view.repositories[0]!.unread).toBeNull();
    expect(view.next_check_at).toBe(now);
    expect(view.recent_merges.map(row => row.pr)).toEqual([8, 9]);
    expect(view.owner_waits.map(row => row.target_kind)).toEqual(['question', 'issue']);
    expect(JSON.stringify([first, view, bbsContext(first)])).not.toMatch(/private-text|example\.org|private\/path|resolved/u);
    const unavailable = observeBbs(first, sample([1], { questions: null, facts: null }));
    expect(bbsHome([unavailable]).owner_waits).toHaveLength(2);
    expect(bbsHome([unavailable]).repositories[0]!.owner_waits).toBeNull();
    expect(bbsHome([observeBbs(unavailable, sample([1]))]).owner_waits).toEqual([]);
  });

  test('orders the waits of all repositories by the time of their source, the oldest first', () => {
    const wait = (target_number: number, created_at: string): BbsParentFactsV1['owner_waits'][number] =>
      ({ parent: 10000, target_kind: 'issue', target_number, category: 'blocking_hold', url, created_at });
    const question = (question_id: string, repository_id: string, created_at: string) =>
      ({ repository_id, question_id, issue: 9, boundary: 'ordinary', state: 'open', created_at }) as const;
    const late = observeBbs(empty(), sample([1, 2, 3], {
      facts: { ...complete, owner_waits: [wait(3, later), wait(2, later), wait(1, '2026-12-19T22:00:00Z')] },
      questions: [question('late', repo, now)],
    }));
    // The order without a time puts repository 2 first.
    const early = observeBbs(createBbsJournal('2', 'other'), sample([], { repository_id: '2',
      operator_repository_id: 'repo_1123456789abcdef', questions: [question('early', '2', '2026-12-20T00:59:59+00:00')] }));
    const view = bbsHome([early, restart(late)]);
    expect(view.owner_waits.map(row => [row.repository_id, row.target_kind, row.target_number, row.created_at])).toEqual([
      [repo, 'issue', 1, '2026-12-19T22:00:00.000Z'], ['2', 'question', 9, '2026-12-20T00:59:59.000Z'],
      [repo, 'question', 9, now], [repo, 'issue', 2, later], [repo, 'issue', 3, later],
    ]);
    expect(decodeBbsHome(JSON.parse(JSON.stringify(view)))).toEqual(view);

    // A push gives a parked PR a new time. The wait keeps its id, so it does not come back as a new one.
    const pushed = observeBbs(late, sample([1, 2, 3], { facts: { ...complete, owner_waits: [wait(1, later)] } }));
    expect(bbsHome([pushed]).owner_waits).toEqual([{ ...view.owner_waits[0]!, created_at: later }]);

    const { created_at: _time, ...untimed } = view.owner_waits[0]!;
    for (const row of [untimed, { ...untimed, created_at: null }, { ...untimed, created_at: 'yesterday' }]) {
      expect(() => decodeBbsHome({ ...view, owner_waits: [row, ...view.owner_waits.slice(1)] })).toThrow('bbs_invalid');
    }
  });

  test('takes the next check from fresh parents only and keeps the board data of the others', () => {
    const old = detach(observeBbs(empty(), sample([1], { next_check_at: now })));
    expect(bbsHome([old])).toMatchObject({ next_check_at: null, repositories: [{ next_check_at: null, open_issues: 1 }] });
    const view = bbsHome([observeBbs(old, sample([2], { parent: 12, board: board([2], 12), next_check_at: later }))]);
    expect(decodeBbsHome(view)).toEqual(view);
    expect(view).toMatchObject({ next_check_at: later, repositories: [{ next_check_at: later, open_issues: 2, freshness: 'stale' }] });
    const unknown = observeBbs(old, sample([], { board: null, facts: null, freshness: 'unknown', next_check_at: now }));
    expect(bbsHome([unknown]).next_check_at).toBeNull();
  });

  test('rejects discontinuous, duplicate or cross-scope persistence and undeclared wire fields', () => {
    const journal = observeBbs(empty(), sample([1]));
    const first = journal.events[0]!;
    for (const events of [[{ ...first, seq: 2 }, ...journal.events.slice(1)], [...journal.events, { ...first, seq: 4 }],
      [{ ...first, key: 'other' }, ...journal.events.slice(1)]]) {
      expect(() => decodeBbsJournal({ ...journal, events }, repo)).toThrow('bbs_invalid');
    }
    expect(() => decodeBbsJournal(journal, '2')).toThrow('bbs_invalid');
    expect(() => decodeBbsJournal({ ...journal, body: privateText }, repo)).toThrow('bbs_invalid');
    expect(() => decodeBbsHome({ ...bbsHome([journal]), status: privateText })).toThrow('bbs_invalid');
    expect(() => decodeBbsMatch({ ...bbsMatch(journal, []), destination: privateText })).toThrow('bbs_invalid');
    expect(() => decodeBbsContext({ ...bbsContext(journal), records: ['{"seq":null,"row":{"body":"secret"}}'] })).toThrow('bbs_invalid');
    expect(() => decodeBbsContext({ ...bbsContext(journal), records: Array(20).fill('') })).toThrow('bbs_limit');
  });

  test('bounds the combined home even when each repository fits in one card', () => {
    const card = bbsHome([observeBbs(empty(), sample([]))]).repositories[0]!;
    const parents = numbers(128).map(parent => ({ ...card.parents[0]!, parent }));
    const repositories = numbers(80).map(id => ({ ...card, parents, repository_id: String(id),
      operator_repository_id: `repo_${String(id).padStart(16, '0')}` }));
    expect(() => decodeBbsHome({ status: '80 repositories, 0 owner waits', repositories, owner_waits: [],
      recent_merges: [], next_check_at: null })).toThrow('bbs_limit');
  });
});
