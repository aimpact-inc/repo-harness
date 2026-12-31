import { expect, test } from 'bun:test';
import type { BoardV1 } from '../../src/core/board/board-contract';
import type { BoardSeatsV1 } from '../../src/core/board/board-snapshot/parents';
import { unavailableDevActivitySnapshot } from '../../src/core/dev-activity/decode';
import type { BoardObserverReads } from '../../src/effects/operator/board-observer';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { createPmWorkRead } from '../../src/effects/operator/pm-work';

const repo = 'owner/repo';
const url = (number: number, comment: number) => 'https://github.com/' + repo + '/issues/' + number + '#issuecomment-' + comment;
const at = '2026-12-31T10:00:00Z';
const after = '2026-12-31T11:00:00Z';
const before = '2026-12-31T09:00:00Z';
const head = 'b'.repeat(40);
const old = url(7, 101), changed = url(7, 102).replace('owner/repo', 'Owner/Repo');
const correction = (reference: string, time: string) => ({
  url: reference, created_at: time, author_association: 'MEMBER',
  body: 'repo-harness scope change\nRe: coordinator decision\nChanged: body\nWhy: correction\nAffects: #8, #9',
});
const confirmation = (id: number, reference: string, time: string, association = 'MEMBER') => ({
  url: url(8, id), created_at: time, author_association: association,
  body: 'repo-harness scope change confirmed\nRe: ' + reference,
});
const row = (number: number) => ({ number, title: 'Issue ' + number, labels: [], updated_at: at, closed_at: null, comments: 1 });

test('independent work reads recover current task, claim, worker, exact PR head and correction evidence without old turns', async () => {
  const comments = new Map([
    [7, [correction(old, before), correction(changed, at)]],
    [8, [
      { url: url(8, 200), created_at: before, author_association: 'MEMBER', body: 'repo-harness issue claim\nRole: worker\nBranch: fix' },
      confirmation(201, old, after),
      confirmation(202, changed, before), // a stale comment cannot prove a later change
      confirmation(203, changed, after, 'NONE'), // an external comment cannot establish receipt
    ]],
  ]);
  const seats = {
    protocol: 1, kind: 'repo-harness.board-seats', observed_at: at, repository_id: '1',
    seats: [{ seat_status: 'observed', seat: 'worker-a', parent: '5', issue: 8, pr: 12, state: 'live', address: 't1', status: 'working', name: null, agent: null, status_kind: null, status_msg: null, status_ms: null, turn: 0, where: null, branch: null }],
  } as BoardSeatsV1;
  const board = {
    repository: repo, parent: { number: 5 }, observed_at: at,
    items: [{ number: 8, title: 'Current worker task', state: 'open', pull_requests: [12], claim: { status: 'active', url: url(8, 200), role: 'worker' } }],
    pull_requests: [{ number: 12, state: 'open', is_draft: false, head_sha: head, url: 'https://github.com/owner/repo/pull/12', required_check: { status: 'success' }, acceptance: { status: 'not_accepted' } }],
  } as unknown as BoardV1;
  const reads: BoardObserverReads = {
    seats: () => ({ state: 'ready', value: seats }),
    parents: () => ({ state: 'ready', etag: 'p', value: { protocol: 5, kind: 'repo-harness.board-parents', observed_at: at, repository: repo, parents: [{ number: 5, title: 'Parent', url: 'https://github.com/owner/repo/issues/5', updated_at: at, sub_issues: { total: 1, completed: 0 } }] } }),
    board: () => ({ state: 'ready', etag: 'b', value: board }),
  };
  let failed = false;
  let movedThread = false;
  let numericRepo = 1;
  let mapping = repo;
  let changeMappingDuringRead = false;
  const run: DevActivityProcessRunner = async (_program, argv) => {
    const path = argv.find(arg => arg.startsWith('repos/'))!;
    const okay = (value: unknown) => ({ ok: true as const, stdout: JSON.stringify(value) });
    if (argv.some(arg => arg === 'POST' || arg === 'PATCH' || arg === 'DELETE')) throw Error('unexpected write');
    if (path === 'repos/' + repo) return okay({ id: numericRepo });
    if (path.includes('state=open')) {
      if (changeMappingDuringRead) mapping = 'other/repo';
      return okay({ rows: 3, issues: [row(7), row(8), row(9)] });
    }
    if (path.includes('state=closed')) return okay({ rows: 0, issues: [] });
    const issue = Number(/issues\/(\d+)/u.exec(path)?.[1]);
    if (movedThread && issue === 9) return okay(path.includes('/comments?') ? [{ ...confirmation(205, changed, after), url: 'https://github.com/other/repo/issues/9#issuecomment-205' }] : { comments: 1 });
    if (!comments.has(issue) || failed && issue === 8) return { ok: false, code: 'failed' };
    return okay(path.includes('/comments?') ? comments.get(issue) : { comments: comments.get(issue)!.length });
  };
  const fresh = () => createPmWorkRead({ read_github: () => mapping, read_activity: unavailableDevActivitySnapshot, read_boards: reads, run_process: run });
  const first = await fresh()('project', new AbortController().signal);
  expect(first).toContain('worker-a terminal t1, issue 8, PR 12');
  expect(first).toContain('Current worker task; claim active ' + url(8, 200));
  expect(first).toContain('head ' + head + ', Required / CI success, acceptance not_accepted');
  expect(first).toContain('Correction ' + old + ' affects #8: legacy confirmation comment observed: ' + url(8, 201));
  expect(first).toContain('Correction ' + changed + ' affects #8: no matching confirmation comment observed');
  expect(first).toContain('Correction ' + changed + ' affects #9: confirmation unknown');
  expect(first).toContain('Mailbox receipt and processing state: not read');
  // A second execution reads the same live sources, not the first execution's turns.
  comments.get(8)!.push(confirmation(204, changed, after));
  const second = await fresh()('project', new AbortController().signal);
  expect(second).toContain('Correction ' + changed + ' affects #8: legacy confirmation comment observed: ' + url(8, 204));
  failed = true;
  const third = await fresh()('project', new AbortController().signal);
  expect(third).toContain('Correction ' + changed + ' affects #8: confirmation unknown');
  expect(third).not.toContain(url(8, 204));
  movedThread = true;
  const moved = await fresh()('project', new AbortController().signal);
  expect(moved).toContain('#9: comments not readable; claim and corrections unknown.');
  expect(moved).not.toContain('other/repo/issues/9');
  numericRepo = 2;
  const wrongSeats = await fresh()('project', new AbortController().signal);
  expect(wrongSeats).toContain('Live terminals: not readable now.');
  expect(wrongSeats).not.toContain('worker-a terminal t1');
  changeMappingDuringRead = true;
  const changedMapping = await fresh()('project', new AbortController().signal);
  expect(changedMapping).toBe('Project facts: repository mapping changed during the read; current work is unknown.');
  expect(changedMapping).not.toContain('Current worker task');
});

test('failed project sources are not shown as a confirmed empty project', async () => {
  const read = createPmWorkRead({
    read_github: () => repo, read_activity: unavailableDevActivitySnapshot,
    read_boards: { seats: () => ({ state: 'pending' }), parents: () => ({ state: 'pending' }), board: () => ({ state: 'pending' }) },
    run_process: async () => ({ ok: false, code: 'failed' }),
  });
  const work = await read('project', new AbortController().signal);
  expect(work).toContain('Issues: not readable now.');
  expect(work).toContain('Live terminals: not readable now.');
  expect(work).toContain('Parent boards: not readable now.');
  expect(work).toContain('Correction coverage is incomplete.');
  expect(work).not.toContain('No parent boards in the observed list.');
});
