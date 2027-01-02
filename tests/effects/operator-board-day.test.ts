import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor, canonicalRepoPath } from '../../src/effects/repo-registry';
import { projectBoardDay, type BoardDayEventV2, type BoardDayV2, type DayPullRequestV1, type DayEventV1 } from '../../src/core/board/day';
import { dayLine, eventsUntil, lineMoves } from '../../src/core/board/day-line';
import { decodeBoardDay, decodeBoardDayView } from '../../src/core/operator/board-day';
import { BOARD_DAY_REREAD_MS, createBoardDayCache } from '../../src/effects/operator/board-day-cache';

const A = 'a'.repeat(40);
const at = (hour: number, minute = 0): string => new Date(2027, 0, 1, hour, minute).toISOString();
const pull = (number: number, fields: Partial<DayPullRequestV1> = {}): DayPullRequestV1 => ({
  number, title: `PR ${number}`, issues: [7], created_at: at(9), merged_at: null, closed_at: null, commits: [], reviews: [],
  comments: { truncated: false, comments: [] }, truncated: [], ...fields,
});
const day = (pulls: DayPullRequestV1[]): BoardDayV2 => projectBoardDay({
  repository: 'o/r', from: at(0), to: at(18), observed_at: at(18), pulls, pulls_truncated: false, launches: [], merged: null, day_finished: false,
});
const line = (value: BoardDayV2, when: string) => dayLine(value, eventsUntil(value, Date.parse(when)));

describe('the Line of one day', () => {
  test('a failed check names itself on the card and stays in Test', () => {
    const value = day([pull(1, { commits: [{ oid: A, authored_at: at(9), observed_at: at(9), checks: [
      { id: '1', name: 'Required / CI', started_at: at(10), completed_at: at(11), result: 'failed' },
    ] }] })]);
    expect(line(value, at(8))).toEqual([]);
    expect(line(value, at(10))).toMatchObject([{ stage: 'test', blocked: null, checks: null, agent: null }]);
    expect(line(value, at(12))).toMatchObject([{ stage: 'test', blocked: 'check_failed', checks: 'Required / CI', agent: null }]);
  });

  test('a card that fails its check keeps the name of the check while a review runs, and shows the reviewer', () => {
    const value = projectBoardDay({
      repository: 'o/r', from: at(0), to: at(18), observed_at: at(18), pulls_truncated: false, merged: null, day_finished: false,
      launches: [{ kind: 'review', receipt: 'r1', runtime: 'claude', at: at(12), seat: 'worker-1', model: null, pull_request: 1, issues: [] }],
      pulls: [pull(1, { commits: [{ oid: A, authored_at: at(9), observed_at: at(9), checks: [
        { id: '1', name: 'Required / CI', started_at: at(10), completed_at: at(11), result: 'failed' },
      ] }] })],
    });
    expect(line(value, at(13))).toMatchObject([{ stage: 'review', blocked: 'check_failed', checks: 'Required / CI', agent: 'claude', role: null, model: null }]);
  });

  test('a late failure of a replaced commit does not change the reason on the card', () => {
    const failed = (id: string, name: string, hour: number) => ({ id, name, started_at: at(10), completed_at: at(hour), result: 'failed' as const });
    const value = day([pull(1, { commits: [
      { oid: A, authored_at: at(9), observed_at: at(9), checks: [failed('1', 'Desktop / Linux', 13)] },
      { oid: 'b'.repeat(40), authored_at: at(9), observed_at: at(9, 30), checks: [failed('2', 'Required / CI', 12)] },
    ] })]);
    expect(line(value, at(14))).toMatchObject([{ blocked: 'check_failed', checks: 'Required / CI' }]);
  });

  test('reviewer is only the latest accepted current-head evidence, including unknown', () => {
    const B = 'b'.repeat(40);
    const event = (id: string, hour: number, kind: DayEventV1['kind'], head_sha: string, detail: string | null): BoardDayEventV2 => ({
      id, at: at(hour), kind, pull_request: 1, source_ref: id, head_sha, commit_time: null, detail, role: null, model: null,
    });
    const events = [
      event('a', 8, 'commit_observed', A, null),
      event('b', 9, 'commit_observed', B, null),
      event('current', 10, 'review_started', B, 'codex'),
      event('old', 11, 'review_returned', A, 'pi'),
      event('check', 12, 'check_failed', B, 'Required / CI'),
      event('unknown', 13, 'review_passed', B, null),
    ];
    const value = { ...day([pull(1)]), events };
    expect(dayLine(value, 4)).toMatchObject([{ agent: 'codex', blocked: null }]);
    expect(dayLine(value, 5)).toMatchObject([{ agent: 'codex', blocked: 'check_failed', checks: 'Required / CI' }]);
    expect(dayLine(value, 6)).toMatchObject([{ agent: null }]);
  });

  test('late events of a replaced head cannot end or restart current activity or replace its maker', () => {
    const B = 'b'.repeat(40);
    const event = (hour: number, kind: DayEventV1['kind'], head_sha: string, detail: string | null = null): BoardDayEventV2 => ({
      id: `${hour}:${kind}`, at: at(hour), kind, pull_request: 1, source_ref: `${hour}`, head_sha, commit_time: null, detail, role: null, model: null,
    });
    const value = { ...day([pull(1)]), events: [
      event(6, 'commit_observed', A), event(7, 'work_started', A, 'codex'),
      event(8, 'commit_observed', B), event(9, 'work_started', B, 'claude'),
      event(10, 'check_started', B), event(11, 'check_passed', A),
      event(12, 'check_passed', B), event(13, 'check_started', A),
      event(14, 'review_started', B, 'pi'), event(15, 'review_returned', A, 'grok'),
      event(16, 'review_passed', B, 'pi'), event(17, 'review_started', A, 'grok'),
      event(18, 'work_started', A, 'grok'),
    ] };
    expect(line(value, at(11))).toMatchObject([{ stage: 'test', activity: { name: 'testing', since: at(10) }, maker: 'claude' }]);
    expect(line(value, at(13))).toMatchObject([{ stage: 'test', activity: null, maker: 'claude' }]);
    expect(line(value, at(15))).toMatchObject([{ stage: 'review', agent: 'pi', activity: { name: 'reviewing', since: at(14) }, maker: 'claude' }]);
    expect(line(value, at(18))).toMatchObject([{ stage: 'review', agent: 'pi', activity: null, maker: 'claude' }]);
  });

  test('the worker stays with the card, and an activity ends with the next record of its kind', () => {
    const event = (hour: number, kind: DayEventV1['kind'], head_sha: string | null, detail: string | null = null): BoardDayEventV2 => ({
      id: `${hour}:${kind}`, at: at(hour), kind, pull_request: 1, source_ref: `${hour}`, head_sha, commit_time: null, detail, role: null, model: null,
    });
    const B = 'b'.repeat(40);
    const value = { ...day([pull(1)]), events: [
      event(8, 'opened', null), event(9, 'work_started', null, 'codex'), event(10, 'commit_observed', A), event(11, 'check_started', A),
      event(12, 'check_failed', A, 'Required / CI'), event(13, 'commit_observed', B), event(14, 'check_passed', B), event(15, 'review_started', B, 'claude'),
      event(16, 'review_passed', B, 'claude'), event(17, 'merged', null),
    ] };
    const cards = value.events.map((_, index) => dayLine(value, index + 1)[0]!);
    expect(cards.map(card => card.activity?.name ?? null)).toEqual([null, 'working', null, 'testing', null, null, null, 'reviewing', null, null]);
    expect(cards.map(card => card.maker)).toEqual([null, ...Array<string>(9).fill('codex')]);
    expect(lineMoves(value).map(move => [move.from, move.to, move.at])).toEqual([
      [null, 'build', at(8)], ['build', 'test', at(11)], ['test', 'build', at(13)], ['build', 'review', at(15)], ['review', 'merged', at(17)],
    ]);
  });

  test('a closed pull request leaves the line, and a blocked card comes first', () => {
    const value = day([pull(1, { closed_at: at(12) }), pull(2, { created_at: at(13) }),
      pull(3, { reviews: [{ id: 'r', state: 'changes_requested', submitted_at: at(10), head_sha: null }] })]);
    expect(line(value, at(11)).map(card => card.pull_request)).toEqual([3, 1]);
    expect(line(value, at(14)).map(card => card.pull_request)).toEqual([3, 2]);
  });

  test('the served document decodes to itself, and another shape is refused', () => {
    const value = projectBoardDay({
      repository: 'o/r', from: at(0), to: at(18), observed_at: at(18), pulls_truncated: false, merged: null, day_finished: false,
      launches: [
        { kind: 'worker', receipt: 'w1', runtime: 'codex', at: at(9, 30), seat: 'worker-1', model: 'gpt-5', pull_request: 1, issues: [] },
        { kind: 'review', receipt: 'r1', runtime: 'claude', at: at(11), seat: 'gatekeeper', model: 'opus', pull_request: 1, issues: [] },
      ],
      pulls: [pull(1, { merged_at: at(12), closed_at: at(12) })],
    });
    expect(decodeBoardDay(JSON.parse(JSON.stringify(value)))).toEqual(value);
    expect(value.protocol).toBe(2);
    expect(() => decodeBoardDay({ ...value, protocol: 1 })).toThrow('board day invalid: protocol');
    expect(line(value, at(11, 30))).toMatchObject([{
      stage: 'review', role: 'gatekeeper', agent: 'claude', model: 'opus',
      maker: 'codex', maker_role: 'worker', maker_model: 'gpt-5',
    }]);
    expect(() => decodeBoardDay({ ...value, events: [{ at: 'now' }] })).toThrow('board day invalid');
    expect(() => decodeBoardDay({ ...value, events: [{ ...value.events[0]!, role: 'orchestrator' }] })).toThrow('board day invalid: role');
  });
});

describe('the day cache of the operator', () => {
  const setup = () => {
    const state = { now: new Date(2027, 0, 1, 12), seen: 'a' as string | null, reads: [] as string[], fail: false, identity: 'first' };
    const read = createBoardDayCache({
      env: {}, scope: async id => id === 'repo' ? { root: '/r', repository: 'o/r', identity: state.identity } : { reason: 'repository_not_found' }, changed: () => state.seen, now: () => state.now,
      read: async ({ date }) => { state.reads.push(date); if (state.fail) throw new Error('rate limit'); return day([]); },
    });
    const get = async (date = '2027-01-01') => { const answer = await read('repo', date); await Bun.sleep(0); return answer; };
    const pass = (ms: number) => { state.now = new Date(state.now.getTime() + ms); };
    return { state, read, get, pass };
  };

  test('an open page causes no second read until the observation changes', async () => {
    const { state, get, pass } = setup();
    expect((await get()).state).toBe('pending');
    expect((await get()).state).toBe('ready');
    pass(BOARD_DAY_REREAD_MS * 10);
    await get();
    expect(state.reads).toHaveLength(1);
    state.seen = 'b';
    expect((await get()).state).toBe('ready');
    expect(state.reads).toHaveLength(2);
    state.seen = 'c';
    pass(BOARD_DAY_REREAD_MS - 1);
    await get();
    expect(state.reads).toHaveLength(2);
  });

  test('a failed second read keeps the last day and tries again without a new observation', async () => {
    const { state, get, pass } = setup();
    await get();
    const ready = await get();
    if (ready.state !== 'ready') throw new Error('expected ready');
    Object.assign(state, { seen: 'b', fail: true });
    pass(BOARD_DAY_REREAD_MS);
    await get();
    const stale = await get();
    expect(stale.state).toBe('stale');
    if (stale.state !== 'stale') throw new Error('expected stale');
    expect(decodeBoardDayView(stale.value).state).toBe('stale');
    expect(stale.etag).not.toBe(ready.etag);
    expect(stale.value.day).toEqual(ready.value.day);
    pass(BOARD_DAY_REREAD_MS);
    await get();
    expect(state.reads).toHaveLength(2);
    state.fail = false;
    pass(3 * 60_000);
    await get();
    expect(state.reads).toHaveLength(3);
    const recovered = await get();
    expect(recovered.state).toBe('ready');
    if (recovered.state !== 'ready') throw new Error('expected recovered');
    expect(recovered.etag).toBe(ready.etag);
  });

  test('new scope never serves old cache, and an unavailable shared observation can refresh at the existing cadence', async () => {
    const { state, get, pass } = setup();
    await get();
    const ready = await get();
    expect(ready.state).toBe('ready');
    state.identity = 'second';
    expect((await get()).state).toBe('pending');
    expect((await get()).state).toBe('ready');
    state.seen = null;
    pass(BOARD_DAY_REREAD_MS);
    await get();
    expect(state.reads).toHaveLength(3);
  });

  test('real local remote changes and ambiguity discard the previous repository day without a GitHub selection call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-board-day-scope-'));
    const project = join(root, 'project');
    mkdirSync(project);
    const env = { PATH: process.env.PATH, HOME: root, REPO_HARNESS_HOME: join(root, 'harness') };
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: project, env, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    };
    const seen: string[] = [];
    const cache = createBoardDayCache({
      env, now: () => new Date(2027, 0, 1, 12), changed: () => 'same',
      read: async ({ expected_repository }) => {
        seen.push(expected_repository);
        return { ...day([]), repository: expected_repository };
      },
    });
    try {
      git('init');
      git('remote', 'add', 'origin', 'https://github.com/o/r.git');
      expect(registerRepoHarnessRepo(project, 'manual', { env, requireAdopted: false }).registered).toBe(true);
      const id = repoHarnessRepoIdFor(canonicalRepoPath(project));
      const get = () => cache(id, '2027-01-01');
      expect((await get()).state).toBe('pending');
      let result = await get();
      for (let i = 0; i < 100 && result.state === 'pending'; i++) { await Bun.sleep(5); result = await get(); }
      expect(result).toMatchObject({ state: 'ready', value: { day: { repository: 'o/r' } } });
      git('remote', 'set-url', 'origin', 'https://github.com/o/other.git');
      expect((await get()).state).toBe('pending');
      result = await get();
      for (let i = 0; i < 100 && result.state === 'pending'; i++) { await Bun.sleep(5); result = await get(); }
      expect(result).toMatchObject({ state: 'ready', value: { day: { repository: 'o/other' } } });
      git('remote', 'add', 'fork', 'https://github.com/o/fork.git');
      expect(await get()).toMatchObject({ state: 'unavailable' });
      expect(seen).toEqual(['o/r', 'o/other']);
    } finally { await cache.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test('retired in-flight reads remain bounded and close aborts the actual reader', async () => {
    let identity = 'a';
    const controls: { finish: () => void; signal: AbortSignal }[] = [];
    const cache = createBoardDayCache({
      env: {}, now: () => new Date(2027, 0, 1, 12), changed: () => null,
      scope: async () => ({ root: '/r', repository: 'o/r', identity }),
      read: ({ signal }) => new Promise((resolve, reject) => {
        controls.push({ finish: () => resolve(day([])), signal });
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    expect((await cache('repo', '2027-01-01')).state).toBe('pending');
    identity = 'b';
    expect((await cache('repo', '2027-01-01')).state).toBe('pending');
    identity = 'c';
    expect((await cache('repo', '2027-01-01')).state).toBe('pending');
    expect(controls).toHaveLength(2);
    controls[0]!.finish();
    await Bun.sleep(0);
    expect((await cache('repo', '2027-01-01')).state).toBe('pending');
    expect(controls).toHaveLength(3);
    await cache.close();
    expect(controls.every(control => control.signal.aborted)).toBe(true);
  });

  test('a finished day is read once', async () => {
    const { state, get, pass } = setup();
    await get('2026-12-31');
    state.seen = 'b';
    pass(BOARD_DAY_REREAD_MS * 2);
    expect((await get('2026-12-31')).state).toBe('ready');
    expect(state.reads).toEqual(['2026-12-31']);
  });

  test('a failed read is shown and waits before the next one; an unknown repository or day reads nothing', async () => {
    const { state, read, get, pass } = setup();
    state.fail = true;
    await get();
    expect(await get()).toEqual({ state: 'unavailable', reason: 'day_read_failed' });
    expect(state.reads).toHaveLength(1);
    pass(5 * 60_000);
    await get();
    expect(state.reads).toHaveLength(2);
    expect(await read('other', '2027-01-01')).toEqual({ state: 'unavailable', reason: 'repository_not_found' });
    expect(await read('repo', '2026-01-01')).toEqual({ state: 'unavailable', reason: 'day_date_invalid' });
  });
});
