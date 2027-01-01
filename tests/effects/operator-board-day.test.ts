import { describe, expect, test } from 'bun:test';
import { projectBoardDay, type BoardDayV1, type DayPullRequestV1 } from '../../src/core/board/day';
import { dayLine, eventsUntil } from '../../src/core/board/day-line';
import { decodeBoardDay } from '../../src/core/operator/board-day';
import { BOARD_DAY_REREAD_MS, createBoardDayCache } from '../../src/effects/operator/board-day-cache';

const A = 'a'.repeat(40);
const at = (hour: number, minute = 0): string => new Date(2027, 0, 1, hour, minute).toISOString();
const pull = (number: number, fields: Partial<DayPullRequestV1> = {}): DayPullRequestV1 => ({
  number, title: `PR ${number}`, issues: [7], created_at: at(9), merged_at: null, closed_at: null, commits: [], reviews: [],
  comments: { truncated: false, comments: [] }, truncated: [], ...fields,
});
const day = (pulls: DayPullRequestV1[]): BoardDayV1 => projectBoardDay({
  repository: 'o/r', from: at(0), to: at(18), observed_at: at(18), pulls, pulls_truncated: false, launches: [], merged: null, day_finished: false,
});
const line = (value: BoardDayV1, when: string) => dayLine(value, eventsUntil(value, Date.parse(when)));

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
    expect(line(value, at(13))).toMatchObject([{ stage: 'review', blocked: 'check_failed', checks: 'Required / CI', agent: 'claude' }]);
  });

  test('a late failure of a replaced commit does not change the reason on the card', () => {
    const failed = (id: string, name: string, hour: number) => ({ id, name, started_at: at(10), completed_at: at(hour), result: 'failed' as const });
    const value = day([pull(1, { commits: [
      { oid: A, authored_at: at(9), observed_at: at(9), checks: [failed('1', 'Desktop / Linux', 13)] },
      { oid: 'b'.repeat(40), authored_at: at(9), observed_at: at(9, 30), checks: [failed('2', 'Required / CI', 12)] },
    ] })]);
    expect(line(value, at(14))).toMatchObject([{ blocked: 'check_failed', checks: 'Required / CI' }]);
  });

  test('a closed pull request leaves the line, and a blocked card comes first', () => {
    const value = day([pull(1, { closed_at: at(12) }), pull(2, { created_at: at(13) }),
      pull(3, { reviews: [{ id: 'r', state: 'changes_requested', submitted_at: at(10), head_sha: null }] })]);
    expect(line(value, at(11)).map(card => card.pull_request)).toEqual([3, 1]);
    expect(line(value, at(14)).map(card => card.pull_request)).toEqual([3, 2]);
  });

  test('the served document decodes to itself, and another shape is refused', () => {
    const value = day([pull(1, { merged_at: at(12), closed_at: at(12) })]);
    expect(decodeBoardDay(JSON.parse(JSON.stringify(value)))).toEqual(value);
    expect(() => decodeBoardDay({ ...value, events: [{ at: 'now' }] })).toThrow('board day invalid');
  });
});

describe('the day cache of the operator', () => {
  const setup = () => {
    const state = { now: new Date(2027, 0, 1, 12), seen: 'a', reads: [] as string[], fail: false };
    const read = createBoardDayCache({
      env: {}, repository: id => id === 'repo' ? '/r' : null, changed: () => state.seen, now: () => state.now,
      read: async ({ date }) => { state.reads.push(date); if (state.fail) throw new Error('rate limit'); return day([]); },
    });
    const get = async (date = '2027-01-01') => { const answer = read('repo', date); await Bun.sleep(0); return answer; };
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
    Object.assign(state, { seen: 'b', fail: true });
    pass(BOARD_DAY_REREAD_MS);
    await get();
    expect((await get()).state).toBe('ready');
    pass(BOARD_DAY_REREAD_MS);
    await get();
    expect(state.reads).toHaveLength(2);
    pass(3 * 60_000);
    await get();
    expect(state.reads).toHaveLength(3);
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
    expect(read('other', '2027-01-01')).toEqual({ state: 'unavailable', reason: 'repository_not_found' });
    expect(read('repo', '2026-01-01')).toEqual({ state: 'unavailable', reason: 'day_date_invalid' });
  });
});
