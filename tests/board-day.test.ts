import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { dayCards, type BoardDayV1, type DayEventV1 } from '../src/core/board/day';
import { dayWindow, readBoardDay } from '../src/effects/board/day-read';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const NOW = new Date(2027, 0, 2, 18, 0);
const at = (hour: number, minute = 0): string => new Date(2027, 0, 1, hour, minute).toISOString();
const connection = (nodes: unknown[], totalCount = nodes.length) => ({ totalCount, nodes });
const run = (databaseId: number, conclusion: string | null, startedAt: string, completedAt: string | null, name = 'Required / CI') =>
  ({ __typename: 'CheckRun', databaseId, name, conclusion, startedAt, completedAt });
const commit = (oid: string, observed: string, checks: unknown[] | null, authoredDate = observed) =>
  ({ commit: { oid, authoredDate, checkSuites: { nodes: [{ createdAt: observed }] }, statusCheckRollup: checks === null ? null : { contexts: connection(checks) } } });
const pull = (number: number, fields: Record<string, unknown> = {}) => ({
  number, title: `PR ${number}`, createdAt: at(9), mergedAt: null, closedAt: null,
  closingIssuesReferences: { nodes: [{ number: 7 }] }, reviews: connection([]), comments: connection([]), commits: connection([]), ...fields,
});

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const launch = (when: string, fields: { issues?: number[]; pr?: number; kind?: 'worker'|'review'|'placement'; receipt?: string }) => {
  const kind=fields.kind ?? (fields.pr === undefined ? 'worker' : 'review');
  return {
    protocol: 'repo-harness.lifecycle-event/v1', at: when, repository_id: 42, kind: 'seat.lifecycle',
    phase: kind === 'worker' ? 'started' : 'launch', seat: kind === 'review' ? 'reviewer' : 'worker-1',
    terminal: null, issues: fields.issues ?? [], pr: fields.pr ?? null, model: kind === 'worker' ? null : 'opus',
    duration_ms: null, transcript_path: null,
    ...(kind==='worker'?{start_receipt:{id:fields.receipt ?? 'sha256:'+'c'.repeat(64),runtime:'codex'}}:{}),
  };
};

/** `merged` is the separate search: its count and the pull requests that it returned. */
async function read(pulls: unknown[], options: { launches?: unknown[]; merged?: [number, number[]]; date?: string; more?: boolean; openPulls?: unknown[]; openMore?: boolean; mergedPages?: readonly { issueCount: number; numbers: readonly number[]; more: boolean; cursor: string | null }[]; onMergedQuery?: (args: readonly string[]) => void; lifecycleText?: string } = {}): Promise<BoardDayV1> {
  const home = mkdtempSync(join(tmpdir(), 'rh-board-day-'));
  homes.push(home);
  mkdirSync(join(home, 'lifecycle'));
  if (options.lifecycleText !== undefined) writeFileSync(join(home, 'lifecycle', '42.jsonl'), options.lifecycleText);
  else if (options.launches) writeFileSync(join(home, 'lifecycle', '42.jsonl'), options.launches.map(line => `${JSON.stringify(line)}\n`).join(''));
  const [issueCount, numbers] = options.merged ?? [0, []];
  let mergedPage = 0;
  return readBoardDay({
    repo_root: '/unused', now: NOW, date: options.date ?? '2027-01-01', env: { REPO_HARNESS_HOME: home },
    gh_runner: (args) => {
      const merged = args.some(arg => arg.includes('merged:'));
      const page = options.mergedPages?.[mergedPage];
      if (merged) { options.onMergedQuery?.(args); mergedPage += 1; }
      const answer = args.includes('graphql') ? { data: { search: merged
          ? { issueCount: page?.issueCount ?? issueCount, nodes: (page?.numbers ?? numbers).map(number => ({ number })),
            pageInfo: { hasNextPage: page?.more ?? false, endCursor: page?.cursor ?? null } }
          : { pageInfo: { hasNextPage: args.some(arg => arg.includes('is:open')) ? options.openMore ?? false : options.more ?? false, endCursor: 'next' }, nodes: args.some(arg => arg.includes('is:open')) ? options.openPulls ?? [] : pulls } } }
          : { id: 42, full_name: 'o/r' };
      return { status: 0, stdout: JSON.stringify(answer) };
    },
  });
}
const card = (day: BoardDayV1, number: number, when: string) => dayCards(day.events, when).find(entry => entry.pull_request === number);

describe('rh board day', () => {
  test('stale still-open work remains visible and searches deduplicate', async () => {
    const stale = pull(2, { createdAt: new Date(2026, 11, 30).toISOString() });
    const day = await read([pull(1)], { openPulls: [pull(1), stale] });
    expect(day.cards.map(card => card.pull_request)).toEqual([1, 2]);
    const partial = await read([pull(1)], { openPulls: [stale], openMore: true });
    expect(partial.missing).toContainEqual({source: 'pull_requests', pull_request: null, reason:'truncated'});
  });

  test('review on a new head lacking CI is observed without inventing a commit', async () => {
    const day = await read([pull(1, {
      commits: connection([commit(A, at(9), [run(1, 'FAILURE', at(10), at(10, 30))]),
        {commit:{oid:B,authoredDate:at(10,40),checkSuites:{nodes:[]},statusCheckRollup:null}}]),
      reviews: connection([
        {id:'b1',state:'CHANGES_REQUESTED',submittedAt:at(11),commit:{oid:B}},
        {id:'a2',state:'APPROVED',submittedAt:at(12),commit:{oid:A}},
        {id:'b2',state:'APPROVED',submittedAt:at(13),commit:{oid:B}},
      ]),
    })]);
    expect(card(day,1,at(11,30))).toMatchObject({stage:'review',blocked:'review_returned'});
    expect(card(day,1,at(12,30))).toMatchObject({stage:'review',blocked:'review_returned'});
    expect(card(day,1,at(13,30))).toMatchObject({stage:'review',blocked:null});
    expect(day.events.some(e=>e.kind==='commit_observed'&&e.head_sha===B)).toBe(false);
  });

  test('checks and reviews clear only their own blocker', () => {
    const event = (kind:DayEventV1['kind'], h:number):DayEventV1 => ({id:kind+h,at:at(h),kind,pull_request:1,head_sha:A,source_ref:kind+h,commit_time:null,detail:null});
    const basics=[event('check_started',9),event('check_failed',10),event('review_returned',11)];
    expect(dayCards([...basics,event('review_passed',12)],at(13))[0]).toMatchObject({stage:'review',blocked:'check_failed'});
    const rerun=[...basics,event('check_started',12),event('check_passed',13)];
    expect(dayCards(rerun,at(14))[0]).toMatchObject({stage:'review',blocked:'review_returned',since:at(11)});
    expect(dayCards([...rerun,event('review_passed',14)],at(15))[0]).toMatchObject({stage:'review',blocked:null});
  });

  test('a failed check keeps the card in test until a new commit arrives', async () => {
    const day = await read([pull(1, {
      mergedAt: at(13), closedAt: at(13),
      commits: connection([
        commit(A, at(9), [run(1, 'FAILURE', at(10), at(10, 30))]),
        commit(B, at(11), [run(2, 'SUCCESS', at(12), at(12, 30))]),
      ]),
    })]);
    expect(card(day, 1, at(10, 45))).toMatchObject({ stage: 'test', blocked: 'check_failed', since: at(10) });
    expect(card(day, 1, at(11))).toMatchObject({ stage: 'build', blocked: null });
    expect(card(day, 1, at(12, 45))).toMatchObject({ stage: 'test', blocked: null });
    expect(card(day, 1, at(13))).toMatchObject({ stage: 'merged', since: at(13) });
  });

  test('an old commit that arrives today does not move work to the past', async () => {
    const day = await read([pull(1, { commits: connection([
      commit(A, at(10), [run(1, 'FAILURE', at(10), at(10, 30))]), commit(B, at(14), null, at(9, 30)),
    ]) })]);
    expect(card(day, 1, at(12))).toMatchObject({ stage: 'test', blocked: 'check_failed' });
    expect(day.events.find(event => event.head_sha === B)).toMatchObject({ kind: 'commit_observed', at: at(14), commit_time: at(9, 30) });
    expect(day.events.some(event => event.kind === 'work_started')).toBe(false);
  });

  test('a worker start counts only for its explicitly bound pull request', async () => {
    const launches = [launch(at(8), { kind: 'worker', issues: [7], pr: 1 }), launch(at(11), { pr: 1 })];
    const one = await read([pull(1)], { launches });
    expect(one.events.filter(event => event.kind === 'work_started' || event.kind === 'review_started').map(event => [event.kind, event.at, event.detail]))
      .toEqual([['work_started', at(8), 'codex'], ['review_started', at(11), 'opus']]);
    expect(card(one, 1, at(8, 30))).toMatchObject({ stage: 'build', since: at(8) });
    const two = await read([pull(1), pull(2)], { launches });
    expect(two.events.filter(event => event.kind === 'work_started').map(event => event.pull_request)).toEqual([1]);
    const unlinked = await read([pull(2)], { launches: [launch(at(8), { kind: 'worker', issues: [7] })] });
    // Another PR closing issue 7 may be outside this day. A unique visible
    // PR is not proof the local start belongs to it.
    expect(unlinked.events.some(event => event.kind === 'work_started')).toBe(false);
  });

  test('only usable worker evidence clears the missing writer indication', async () => {
    const absent = await read([pull(1)], {launches:[launch(at(8),{kind:'worker',issues:[7]}),launch(at(9),{pr:1})]});
    expect(absent.missing).toContainEqual({source:'writers',pull_request:null,reason:'no_record'});
    const previous = new Date(2026,11,31,23,0).toISOString();
    const earlier = await read([pull(1,{createdAt:previous})], {launches:[launch(previous,{kind:'worker',issues:[7],pr:1})]});
    expect(earlier.events.some(event=>event.kind==='work_started')).toBe(true);
    expect(earlier.missing).not.toContainEqual({source:'writers',pull_request:null,reason:'no_record'});
  });

  test('placement, duplicate receipts and ambiguous explicit PRs never fabricate worker starts', async () => {
    const starts=[
      launch(at(8),{kind:'placement',issues:[7,8]}),
      launch(at(8,5),{kind:'worker',issues:[7],pr:1}),
      launch(at(8,5),{kind:'worker',issues:[7],pr:1}),
      launch(at(8,6),{kind:'worker',issues:[8],pr:1,receipt:'sha256:'+'d'.repeat(64)}),
    ];
    const day=await read([pull(1),pull(2,{closingIssuesReferences:{nodes:[{number:8}]}})],{launches:starts});
    expect(day.events.filter(event=>event.kind==='work_started').map(event=>event.pull_request)).toEqual([1]);
    expect(day.events.some(event=>event.kind==='review_started')).toBe(false);
    const placement=await read([pull(1)],{launches:[starts[0]]});
    expect(placement.events.some(event=>event.kind==='work_started')).toBe(false);
    expect(placement.missing).toContainEqual({source:'writers',pull_request:null,reason:'no_record'});
    const conflict=await read([pull(1)],{launches:[starts[1],launch(at(8,7),{kind:'worker',issues:[7],pr:1})]});
    expect(conflict.events.some(event=>event.kind==='work_started')).toBe(false);
    const conflictingRuntime={...starts[1],start_receipt:{id:starts[1]!.start_receipt!.id,runtime:'pi'}};
    const runtimeConflict=await read([pull(1)],{launches:[starts[1],conflictingRuntime]});
    expect(runtimeConflict.events.some(event=>event.kind==='work_started')).toBe(false);
  });

  test('a later verified PR link attributes the original issue start, not placement or the link time', async () => {
    const start=launch(at(8),{kind:'worker',issues:[7]});
    const link={...start,phase:'linked',at:at(10),pr:1};
    const merged=pull(1,{mergedAt:at(13),closedAt:at(13),commits:connection([commit(A,at(9),[run(1,'SUCCESS',at(9),at(10))])])});
    const good=await read([merged],{launches:[start,link],merged:[1,[1]]});
    expect(good.events.filter(event=>event.kind==='work_started')).toMatchObject([{at:at(8),pull_request:1}]);
    expect(good.coverage).toMatchObject({work_start:1,complete:1});
    for(const launches of [[link],[start],[{...start,phase:'launch',start_receipt:undefined},link],
      [start,{...link,pr:2}],[start,link,{...link,pr:2}],[start,{...link,at:at(14)}],[start,{...link,at:at(7)}],
      [start,{...link,issues:[8]}]]) {
      const day=await read([merged],{launches,merged:[1,[1]]});
      expect(day.events.filter(event=>event.kind==='work_started')).toEqual([]);
      expect(day.coverage).toMatchObject({work_start:0,complete:0});
    }
  });

  test('coverage counts the separate list of merges and needs a recorded start', async () => {
    const done = (number: number, issue: number, oid: string) => pull(number, {
      mergedAt: at(13), closedAt: at(13), closingIssuesReferences: { nodes: [{ number: issue }] },
      commits: connection([commit(oid, at(10), [run(number, 'SUCCESS', at(10), at(11))])]),
    });
    const pulls = [done(1, 7, A), done(2, 8, B)];
    const launches = [launch(at(8), { kind: 'worker', issues: [7], pr: 1 })];
    expect((await read(pulls, { launches, merged: [3, [1, 2, 3]] })).coverage)
      .toEqual({ status: 'measured', merged: 3, github_facts: 2, work_start: 1, complete: 1 });
    expect((await read(pulls, { merged: [101, [1, 2]] })).coverage).toEqual({ status: 'unmeasurable', reason: 'truncated' });
    expect((await read(pulls, { merged: [3, [1, 2, 3]], more: true })).coverage).toEqual({ status: 'unmeasurable', reason: 'truncated' });
    expect((await read([])).coverage).toEqual({ status: 'unmeasurable', reason: 'no_merges' });
    expect((await read([], { date: '2027-01-02' })).coverage).toEqual({ status: 'unmeasurable', reason: 'day_not_finished' });
  });

  test('a high-throughput day uses all independently paged merged PRs, never a truncated or duplicate denominator', async () => {
    const first = Array.from({ length: 100 }, (_, index) => index + 1);
    const rest = Array.from({ length: 17 }, (_, index) => index + 101);
    const valid = [
      { issueCount: 117, numbers: first, more: true, cursor: 'second-page' },
      { issueCount: 117, numbers: rest, more: false, cursor: null },
    ];
    const pullWithFacts = pull(117, {
      mergedAt: at(13), closedAt: at(13),
      commits: connection([commit(A, at(10), [run(117, 'SUCCESS', at(10), at(11))])]),
    });
    const mergedQueries: (readonly string[])[] = [];
    expect((await read([pullWithFacts], { launches: [], mergedPages: valid, onMergedQuery: args => mergedQueries.push(args) })).coverage).toEqual({
      status: 'measured', merged: 117, github_facts: 1, work_start: 0, complete: 0,
    });
    expect(mergedQueries.length).toBe(2);
    expect(mergedQueries[0]?.some(arg => arg.startsWith('after='))).toBe(false);
    expect(mergedQueries[1]).toContain('after=second-page');
    let unfinishedQueries = 0;
    expect((await read([], { date: '2027-01-02', onMergedQuery: () => unfinishedQueries++ })).coverage).toEqual({ status: 'unmeasurable', reason: 'day_not_finished' });
    expect(unfinishedQueries).toBe(0);
    for (const invalid of [
      [valid[0]!, { ...valid[1]!, numbers: [...rest.slice(0, -1), 100] }],
      [valid[0]!, { ...valid[1]!, issueCount: 118 }],
      [{ ...valid[0]!, cursor: null }],
      [valid[0]!, { ...valid[1]!, more: true, cursor: 'second-page' }],
      [{ ...valid[0]!, issueCount: 1001 }],
    ]) {
      expect((await read([pullWithFacts], { mergedPages: invalid })).coverage).toEqual({ status: 'unmeasurable', reason: 'truncated' });
    }
  });

  test('an absent worker index has unknown coverage, not an observed empty index', async () => {
    const done = pull(1, {
      mergedAt: at(13), closedAt: at(13),
      commits: connection([commit(A, at(10), [run(1, 'SUCCESS', at(10), at(11))])]),
    });
    const absent = await read([done], { merged: [1, [1]] });
    expect(absent.coverage).toEqual({ status: 'measured', merged: 1, github_facts: 1, work_start: null, complete: null });
    expect(absent.missing).toContainEqual({ source: 'writers', pull_request: null, reason: 'no_record' });
    expect(absent.events.some(event => event.kind === 'merged')).toBe(true);
    expect(absent.events.some(event => event.kind === 'work_started')).toBe(false);
    const { decodeBoardDay } = await import('../src/core/operator/board-day');
    expect(decodeBoardDay(JSON.parse(JSON.stringify(absent)))).toEqual(absent);

    const empty = await read([done], { merged: [1, [1]], lifecycleText: '' });
    expect(empty.coverage).toEqual({ status: 'measured', merged: 1, github_facts: 1, work_start: 0, complete: 0 });
    expect(empty.missing).toContainEqual({ source: 'writers', pull_request: null, reason: 'no_record' });
  });

  test('an unreadable worker source preserves the independent GitHub facts and does not measure missing worker evidence as zero', async () => {
    const done = pull(1, {
      mergedAt: at(13), closedAt: at(13),
      commits: connection([commit(A, at(10), [run(1, 'SUCCESS', at(10), at(11))])]),
    });
    const result = await read([done], { merged: [1, [1]], lifecycleText: 'corrupt local record\n' });
    expect(result.coverage).toEqual({ status: 'measured', merged: 1, github_facts: 1, work_start: null, complete: null });
    expect(result.missing).toContainEqual({ source: 'writers', pull_request: null, reason: 'not_read' });
    expect(result.events.some(event => event.kind === 'merged')).toBe(true);
    expect(result.events.some(event => event.kind === 'work_started')).toBe(false);
    const { decodeBoardDay } = await import('../src/core/operator/board-day');
    expect(decodeBoardDay(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(() => decodeBoardDay({ ...result, coverage: { ...result.coverage, complete: 0 } })).toThrow('board day invalid');
  });

  test('post-merge checks and commits stay visible but are not pre-merge manufacturing evidence', async () => {
    const done = (number: number, issue: number, observed: string, started: string, completed: string, result: string) => pull(number, {
      mergedAt: at(13), closedAt: at(13), closingIssuesReferences: { nodes: [{ number: issue }] },
      commits: connection([commit(A, observed, [run(number, result, started, completed)])]),
    });
    const pulls = [
      done(1, 7, at(9), at(14), at(15), 'SUCCESS'),
      done(2, 8, at(9), at(12), at(14), 'SUCCESS'),
      done(3, 9, at(14), at(14), at(15), 'SUCCESS'),
      done(4, 10, at(9), at(10), at(12), 'FAILURE'),
    ];
    const starts = pulls.map((_, index) => launch(at(8),{kind:'worker',issues:[7+index],pr:1+index,receipt:'sha256:'+String(index+1).repeat(64)}));
    const day=await read(pulls,{launches:starts,merged:[4,[1,2,3,4]]});
    // The metric measures actual trace coverage, not success: an observed pre-merge failure still counts.
    expect(day.coverage).toEqual({status:'measured',merged:4,github_facts:1,work_start:4,complete:1});
    expect(day.events.filter(event=>event.pull_request===1&&event.kind==='check_passed')).toMatchObject([{at:at(15)}]);
    expect(card(day,1,at(12))?.stage).toBe('build');
    expect(card(day,1,at(16))).toMatchObject({stage:'merged',since:at(13)});
  });

  test('two records with the same time and commit stay two events', async () => {
    const review = (id: string) => ({ id, state: 'APPROVED', submittedAt: at(11), commit: { oid: A } });
    const day = await read([pull(1, { reviews: connection([review('r1'), review('r2')]) })]);
    expect(day.events.filter(event => event.kind === 'review_passed').map(event => event.source_ref)).toEqual(['r1', 'r2']);
    expect(new Set(day.events.map(event => event.id)).size).toBe(day.events.length);
  });

  test('a late result of a replaced commit does not block the new work', async () => {
    const day = await read([pull(1, { commits: connection([
      commit(A, at(9), [run(1, 'FAILURE', at(10), at(11, 30))]), commit(B, at(11), null),
    ]) })]);
    expect(card(day, 1, at(12))).toMatchObject({ stage: 'build', blocked: null });
  });

  test('a check of a replaced commit that starts late changes nothing', async () => {
    const day = await read([pull(1, { commits: connection([
      commit(A, at(10), [run(1, 'FAILURE', at(12), at(12, 30))]), commit(B, at(11), null),
    ]) })]);
    expect(card(day, 1, at(13))).toMatchObject({ stage: 'build', since: at(9), blocked: null });
  });

  test('a review of a commit that GitHub gave no time for still counts', async () => {
    const day = await read([pull(1, {
      commits: connection([{ commit: { oid: A, authoredDate: at(9), checkSuites: { nodes: [] }, statusCheckRollup: null } }]),
      reviews: connection([{ id: 'r1', state: 'CHANGES_REQUESTED', submittedAt: at(11), commit: { oid: A } }]),
    })]);
    expect(card(day, 1, at(12))).toMatchObject({ stage: 'review', blocked: 'review_returned' });
  });

  test('a check that fails during the review marks the card in review, and an approval does not clear it', async () => {
    const day = await read([pull(1, {
      commits: connection([commit(A, at(9), [run(1, 'FAILURE', at(10), at(12))])]),
      reviews: connection([{ id: 'r1', state: 'APPROVED', submittedAt: at(13), commit: { oid: A } }]),
    })], { launches: [launch(at(11), { pr: 1 })] });
    expect(card(day, 1, at(12))).toMatchObject({ stage: 'review', since: at(11), blocked: 'check_failed' });
    expect(card(day, 1, at(13))).toMatchObject({ stage: 'review', since: at(11), blocked: 'check_failed' });
  });

  test('a returned review stays in review and names the reviewer', async () => {
    const day = await read([pull(1, {
      commits: connection([commit(A, at(9), null)]),
      comments: connection([{
        url: 'https://github.com/o/r/pull/1#issuecomment-2', createdAt: at(11), authorAssociation: 'MEMBER',
        body: `repo-harness acceptance record\nSeat: reviewer\n\n| Round | Role | Subject | Verdict |\n| --- | --- | --- | --- |\n| 1 | codex (gpt), read-only | ${A} | FAIL |`,
      }]),
    })], { launches: [launch(at(10), { pr: 1 })] });
    expect(card(day, 1, at(10))).toMatchObject({ stage: 'review', blocked: null });
    expect(card(day, 1, at(11))).toMatchObject({ stage: 'review', blocked: 'review_returned' });
    expect(day.events.find(event => event.kind === 'review_returned')?.detail).toBe('codex');
  });

  test('one merge does not finish another pull request of the same issue', async () => {
    const day = await read([pull(1, { mergedAt: at(12), closedAt: at(12) }), pull(2)]);
    expect(day.cards.map(entry => [entry.pull_request, entry.stage])).toEqual([[1, 'merged'], [2, 'build']]);
  });

  test('a cancelled or running check is no result', async () => {
    const day = await read([
      pull(1, { commits: connection([commit(A, at(9), [run(1, 'CANCELLED', at(10), at(10, 5))])]) }),
      pull(2, { commits: connection([commit(B, at(9), [run(2, 'SUCCESS', at(10), at(10, 5)), run(3, null, at(10), null, 'Other')])]) }),
    ]);
    expect(day.events.some(event => event.kind === 'check_passed' || event.kind === 'check_failed')).toBe(false);
  });

  test('a partial source is named and the known facts stay', async () => {
    const day = await read([pull(1, { commits: connection([commit(A, at(9), null)], 16) })]);
    expect(day.missing).toContainEqual({ source: 'commits', pull_request: 1, reason: 'truncated' });
    expect(day.missing).toContainEqual({ source: 'owner_waits', pull_request: null, reason: 'not_read' });
    expect(day.missing).toContainEqual({ source: 'writers', pull_request: null, reason: 'no_record' });
    expect(day.cards).toHaveLength(1);
  });

  test('a malformed answer fails and a pull request that ended before the day is left out', async () => {
    await expect(read([pull(1, { createdAt: 'yesterday' })])).rejects.toThrow('unexpected pull request');
    const old = new Date(2026, 11, 30, 9).toISOString();
    expect((await read([pull(1, { createdAt: old, mergedAt: old, closedAt: old })])).pull_requests).toEqual([]);
  });

  test('the day must be a real day of the last week', () => {
    expect(dayWindow(undefined, NOW)).toEqual({ from: new Date(2027, 0, 2), to: NOW, finished: false });
    for (const date of ['2026-02-30', '2027-01-03', '2026-12-01', 'today']) expect(() => dayWindow(date, NOW)).toThrow('--date');
  });
});
