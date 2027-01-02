import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from '../../src/core/dev-activity/types';
import { dayLine, eventsUntil } from '../../src/core/board/day-line';
import { decodeFactoryDay, decodeFactoryRecord, EMPTY_FACTORY_RECORD, projectFactoryDay, recordFactoryObservation, type FactoryLaunch, type FactoryRecord } from '../../src/core/dev-activity/factory-day';
import { createFactoryDay, factoryLaunches, factoryRecordPath } from '../../src/effects/operator/factory-day';
import { repoHarnessRepoIdFor, registerRepoHarnessRepo } from '../../src/effects/repo-registry';

const REPO = 'repo_0123456789abcdef';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const at = (hour: number, minute = 0, day = 2): string => new Date(2027, 0, day, hour, minute).toISOString();
const KEEP = new Date(2026, 11, 26).toISOString();

const pull = (number: number, fields: Partial<DevActivityPullRequest> = {}): DevActivityPullRequest => ({
  number, title: `Change ${number}`, url: 'https://github.com/o/r/pull/1', state: 'open', is_draft: false, base_branch: 'main', merge_state: 'CLEAN',
  ci: 'pending', ci_at: null, review: 'none', updated_at: at(9), merged_at: null, closed_at: null, head_sha: A, changed_files: null, ...fields,
});
const merged = (number: number, when: string) => pull(number, { state: 'merged', ci: null, head_sha: null, merged_at: when, closed_at: when, updated_at: when });
const snapshot = (collected_at: string, pulls: readonly DevActivityPullRequest[], repository_id = REPO): DevActivitySnapshotV2 => ({
  projection_version: 'repo-harness.dev-activity.v2', status: 'ready', collected_at, unreadable_registrations: 0, attention: [],
  repositories: [{ repository_id, display_name: 'sample', github: 'o/r', default_branch: 'main', sources: [{ kind: 'github', status: 'ok', reason: null, observed_at: collected_at }] }],
  items: pulls.map(pr => ({
    id: `${repository_id}:${pr.number}`, repository_id, branch: `b${pr.number}`, title: pr.title, column: 'building', hidden: null, worktrees: [],
    column_since: pr.state === 'open' ? at(9) : pr.merged_at, pull_request: pr,
  })),
});
const observe = (...snapshots: readonly DevActivitySnapshotV2[]): FactoryRecord =>
  snapshots.reduce((record, next) => recordFactoryObservation(record, next, KEEP), EMPTY_FACTORY_RECORD);
const kinds = (record: FactoryRecord) => record.repositories[REPO]!.events.map(event => [event.kind, event.at, event.timed]);
const day = (record: FactoryRecord, launches: readonly FactoryLaunch[] = [], complete = true) => projectFactoryDay({
  date: '2027-01-02', from: at(0), to: at(18), previous: null, record, repositories: [{ repository_id: REPO, merges_complete: complete, merges_read_at: null, launches }],
});

const launch = (fields: Partial<FactoryLaunch>): FactoryLaunch => ({ id: 'w', kind: 'work_started', at: at(10), seat: 'worker-1', agent: 'codex', model: null, issue: 7, pull_request: null, ...fields });

describe('the local record of the factory day', () => {
  test('each change between two observations is one event, and the same observation adds nothing', () => {
    const first = snapshot(at(9, 1), [pull(1)]);
    const failed = snapshot(at(9, 31), [pull(1, { ci: 'failure' })]);
    const fixed = snapshot(at(10, 1), [pull(1, { ci: 'pending', head_sha: B })]);
    const passed = snapshot(at(10, 21), [pull(1, { ci: 'success', head_sha: B, review: 'approved' })]);
    const done = snapshot(at(10, 41), [merged(1, at(10, 33))]);
    const record = observe(first, first, failed, failed, fixed, passed, done, done);
    expect(kinds(record)).toEqual([
      ['opened', at(9), true], ['check_started', at(9, 1), false], ['check_failed', at(9, 31), false],
      ['commit_observed', at(10, 1), false], ['check_started', at(10, 1), false], ['check_passed', at(10, 21), false], ['review_passed', at(10, 21), false],
      ['merged', at(10, 33), true],
    ]);
    const repo = day(record).repositories[0]!;
    expect(dayLine(repo, 3)).toMatchObject([{ pull_request: 1, title: 'Change 1', blocked: 'check_failed' }]);
    expect(dayLine(repo, 4)).toMatchObject([{ stage: 'build', blocked: null }]);
    expect(dayLine(repo, repo.events.length)).toMatchObject([{ stage: 'merged' }]);
  });

  test('a check has the time that GitHub gives for it, and a new commit was there before its check', () => {
    const record = observe(
      snapshot(at(9, 10), [pull(1, { ci_at: at(9, 5) })]),
      snapshot(at(10), [pull(1, { ci: 'failure', ci_at: at(9, 20) })]),
      snapshot(at(11), [pull(1, { ci: 'success', ci_at: at(10, 40), head_sha: B })]),
    );
    expect(kinds(record)).toEqual([
      ['opened', at(9), true], ['check_started', at(9, 5), true], ['check_failed', at(9, 20), true],
      ['commit_observed', at(10, 40), false], ['check_passed', at(10, 40), true],
    ]);
    const repo = day(record).repositories[0]!;
    expect(dayLine(repo, eventsUntil(repo, Date.parse(at(9, 30))))).toMatchObject([{ blocked: 'check_failed' }]);
    expect(dayLine(repo, repo.events.length)).toMatchObject([{ blocked: null }]);
  });

  test('a new failed round on the same head is a new fact even if both observations are red', () => {
    const record = observe(
      snapshot(at(10), [pull(1, { ci: 'failure', ci_at: at(9, 30) })]),
      snapshot(at(11), [pull(1, { ci: 'failure', ci_at: at(10, 30) })]),
      snapshot(at(12), [pull(1, { ci: 'failure', ci_at: at(10, 30) })]),
    );
    expect(kinds(record).filter(([kind]) => kind === 'check_failed')).toEqual([
      ['check_failed', at(9, 30), true], ['check_failed', at(10, 30), true],
    ]);
  });

  test('a check time that does not fit the record is not used', () => {
    // The checks of the branch ended before its pull request opened.
    expect(kinds(observe(snapshot(at(10), [pull(1, { ci: 'failure', ci_at: at(8) })])))).toEqual([['opened', at(9), true], ['check_failed', at(10), false]]);
    // The last look still saw the check run at that time.
    const late = observe(snapshot(at(10), [pull(1)]), snapshot(at(11), [pull(1, { ci: 'failure', ci_at: at(9, 59) })]));
    expect(kinds(late).at(-1)).toEqual(['check_failed', at(11), false]);
    // Nothing says when a pull request opened again, so its check keeps the time of the look too.
    const closed = pull(1, { state: 'closed', closed_at: at(9, 30), ci: null, head_sha: null });
    expect(kinds(observe(snapshot(at(9, 10), [pull(1)]), snapshot(at(10), [closed]), snapshot(at(11), [pull(1, { ci: 'failure', ci_at: at(10, 30) })]))).slice(-2)).toEqual([['opened', at(11), false], ['check_failed', at(11), false]]);
    // The clock of GitHub is ahead of this machine.
    expect(kinds(observe(snapshot(at(10), [pull(1, { ci: 'failure', ci_at: at(10, 1) })]))).at(-1)).toEqual(['check_failed', at(10), false]);
  });

  test('a snapshot that repeats an older answer of GitHub keeps the time of that answer', () => {
    const answer = (collected: string, answered: string, ci: 'pending' | 'failure') => {
      const next = snapshot(collected, [pull(1, { ci })]);
      return { ...next, repositories: next.repositories.map(repo => ({ ...repo, sources: repo.sources.map(source => ({ ...source, observed_at: answered })) })) };
    };
    const record = observe(answer(at(9, 1), at(9, 1), 'pending'), answer(at(12), at(9, 1), 'pending'), answer(at(12, 1), at(12, 1), 'failure'));
    expect(kinds(record).filter(([kind]) => kind === 'check_failed')).toEqual([['check_failed', at(12, 1), false]]);
  });

  test('a state from before the first look, and a change after a long gap, get no time of their own', () => {
    const record = observe(snapshot(at(12), [pull(1, { ci: 'failure', review: 'changes_requested', updated_at: at(10) })]), snapshot(at(15), [pull(1, { ci: 'success', review: 'changes_requested' })]));
    expect(kinds(record)).toEqual([['opened', at(9), true], ['check_failed', at(12), false], ['review_returned', at(12), false], ['check_passed', at(15), false]]);
    // The state is still true: the card passed its checks and stands returned.
    const repo = day(record).repositories[0]!;
    expect(dayLine(repo, repo.events.length)).toMatchObject([{ blocked: 'review_returned' }]);
    // Before the first look nothing says that a check failed.
    expect(dayLine(repo, eventsUntil(repo, Date.parse(at(11, 59))))).toMatchObject([{ stage: 'build', blocked: null }]);
  });

  test('an unavailable or older observation changes nothing', () => {
    const record = observe(snapshot(at(9, 30), [pull(1)]));
    expect(recordFactoryObservation(record, { ...snapshot(at(10), []), status: 'unavailable' }, KEEP)).toBe(record);
    expect(recordFactoryObservation(record, snapshot(at(9), [pull(1, { ci: 'failure' })]), KEEP)).toEqual(record);
  });

  test('a project that the snapshot could not read keeps its record until it is too old', () => {
    const record = observe(snapshot(at(9, 30), [pull(1)]));
    const without = { ...snapshot(at(10), []), unreadable_registrations: 1, repositories: [] };
    expect(recordFactoryObservation(record, without, KEEP)).toEqual(record);
    expect(recordFactoryObservation(record, without, at(0, 0, 3)).repositories).toEqual({});
  });

  test('old events leave the record, but an open pull request keeps its own', () => {
    const record = observe(snapshot(at(9, 30), [pull(1), merged(2, at(8, 0, 1))]));
    const later = recordFactoryObservation(record, snapshot(at(9, 40), [pull(1)]), at(0));
    expect(later.repositories[REPO]!.events.map(event => event.pull_request)).toEqual([1, 1]);
    expect(Object.keys(later.repositories[REPO]!.pulls)).toEqual(['1']);
  });

  test('work that merged on an earlier day is not on this day, and a cut source is not complete', () => {
    const value = day(observe(snapshot(at(9, 30), [merged(2, at(20, 0, 1)), merged(3, at(9, 10))])), [], false).repositories[0]!;
    expect(value.pull_requests.map(pr => pr.number)).toEqual([3]);
    expect(value.merges_complete).toBe(false);
  });

  test('a previous close does not erase an observed reopening or the later merge', () => {
    const closed = (when: string) => pull(1, { state: 'closed', closed_at: when, ci: null });
    const prior = snapshot(at(21, 0, 1), [closed(at(20, 0, 1))]);
    // A merge can be first observed after reopening, without a snapshot of that reopening.
    const direct = day(observe(prior, snapshot(at(12), [merged(1, at(11))]))).repositories[0]!;
    expect(direct.events.filter(event => event.kind === 'merged')).toMatchObject([{ pull_request: 1, at: at(11) }]);
    expect(dayLine(direct, direct.events.length)).toMatchObject([{ stage: 'merged' }]);
    const reopened = observe(prior, snapshot(at(9), [pull(1)]));
    const active = day(reopened).repositories[0]!;
    expect(active.events).toContainEqual(expect.objectContaining({ kind: 'opened', timed: false, at: at(9) }));
    expect(dayLine(active, active.events.length)).toMatchObject([{ stage: 'test' }]);
    const again = observe(prior, snapshot(at(9), [pull(1)]), snapshot(at(10), [closed(at(9, 30))]));
    const final = day(again).repositories[0]!;
    expect(final.events.filter(event => event.kind === 'closed').map(event => event.at)).toEqual([at(20, 0, 1), at(9, 30)]);
    expect(dayLine(final, final.events.length)).toEqual([]);
  });

  test('a start that names a pull request moves its card, and one that names only an issue is a worker', () => {
    const value = day(observe(snapshot(at(9, 30), [pull(1)])), [
      launch({ id: 'a', pull_request: 1 }), launch({ id: 'b' }),
      launch({ id: 'c', at: at(13), issue: 8 }), launch({ id: 'd', at: at(10), pull_request: 99 }), launch({ id: 'old', at: at(10, 0, 1) }),
    ]).repositories[0]!;
    expect(value.events.filter(event => event.kind === 'work_started')).toMatchObject([{ pull_request: 1, detail: 'codex' }]);
    expect(value.workers).toEqual([
      { id: 'b', agent: 'codex', issue: 7, at: at(10) },
      { id: 'c', agent: 'codex', issue: 8, at: at(13) },
    ]);
  });

  test('a start on an issue moves to its pull request when the link came before the merge', () => {
    const record = observe(snapshot(at(9, 30), [merged(1, at(12))]));
    const early = day(record, [launch({ id: 'a', pull_request: 1, linked_at: at(11) })]).repositories[0]!;
    expect(early.events.filter(event => event.kind === 'work_started')).toMatchObject([{ pull_request: 1, at: at(10) }]);
    expect(early.workers).toEqual([]);
    for (const start of [launch({ id: 'a', pull_request: 1, linked_at: at(13) }), launch({ id: 'a', pull_request: 99, linked_at: at(11) })]) {
      const other = day(record, [start]).repositories[0]!;
      expect(other.events.filter(event => event.kind === 'work_started')).toEqual([]);
      expect(other.workers).toMatchObject([{ id: 'a', issue: 7 }]);
    }
  });

  test('a dispatch without a confirmed start is not work', () => {
    const base = { kind: 'seat.lifecycle' as const, seat: 'worker-1', terminal: null, issues: [7], pr: null, model: null, duration_ms: null, transcript_path: null, at: at(10) };
    expect(factoryLaunches([{ ...base, phase: 'launch' }])).toEqual([]);
    expect(factoryLaunches([{ ...base, phase: 'started', start_receipt: { id: `sha256:${'c'.repeat(64)}`, runtime: 'pi' } }])).toMatchObject([{ kind: 'work_started', agent: 'pi', issue: 7 }]);
    expect(factoryLaunches([{ ...base, phase: 'launch', seat: 'gatekeeper', pr: 4, model: 'gpt-6' }])).toMatchObject([{ kind: 'review_started', pull_request: 4 }]);
  });

  test('Campus replay preserves confirmed Worker and exact fallback review roles across the actual wire projection', () => {
    const record = observe(snapshot(at(9, 30), [pull(1)]));
    const stored = JSON.stringify({ protocol: 1, ...record });
    const base = { kind: 'seat.lifecycle' as const, terminal: null, issues: [7], pr: 1, duration_ms: null, transcript_path: null };
    const launches = factoryLaunches([
      { ...base, phase: 'started', seat: 'worker-claude-high', model: null, at: at(10),
        start_receipt: { id: `sha256:${'c'.repeat(64)}`, runtime: 'claude' } },
      { ...base, phase: 'launch', seat: 'gatekeeper-fallback', model: 'opus', at: at(11) },
    ]);
    const projected = decodeFactoryDay(JSON.parse(JSON.stringify(day(record, launches))));
    const repo = projected.repositories[0]!;
    expect(projected.protocol).toBe(2);
    expect(repo.events.find(event => event.kind === 'opened')).toMatchObject({ role: null, model: null });
    expect(repo.events.find(event => event.kind === 'work_started')).toMatchObject({ role: 'worker', model: null, detail: 'claude' });
    expect(repo.events.find(event => event.kind === 'review_started')).toMatchObject({ role: 'gatekeeper-fallback', model: 'opus', detail: 'opus' });
    expect(dayLine(repo, repo.events.length)).toMatchObject([{ stage: 'review', role: 'gatekeeper-fallback', model: 'opus', maker: 'claude', maker_role: 'worker', maker_model: null }]);
    expect(JSON.stringify({ protocol: 1, ...record })).toBe(stored);
    expect(decodeFactoryRecord(JSON.parse(stored))).toEqual(record);
    expect(() => decodeFactoryDay({ ...projected, protocol: 1 })).toThrow();
    const withoutRole = repo.events.map(({ role, ...event }) => event);
    expect(() => decodeFactoryDay({ ...projected, repositories: [{ ...repo, events: withoutRole }] })).toThrow();
  });

  test('the document and the record decode strictly', () => {
    const record = observe(snapshot(at(9, 30), [pull(1)]));
    expect(decodeFactoryDay(JSON.parse(JSON.stringify(day(record))))).toEqual(day(record));
    expect(decodeFactoryRecord(JSON.parse(JSON.stringify({ protocol: 1, ...record })))).toEqual(record);
    expect(() => decodeFactoryRecord({ protocol: 2, repositories: {} })).toThrow();
    expect(() => decodeFactoryDay({ ...day(record), extra: 1 })).toThrow();
  });
});

describe('the operator source of the factory day', () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), 'rh-factory-day-'));
    homes.push(home);
    const root = join(home, 'sample');
    mkdirSync(root);
    spawnSync('git', ['init', '-q', root]);
    const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, 'state') };
    return { env, repo: registerRepoHarnessRepo(root, 'manual', { env, requireAdopted: false }) };
  };

  test('it keeps the record across a restart and names the last day with a record', () => {
    const { env } = setup();
    const id = createFactoryDay({ env, activity: () => snapshot(at(0), []), now: () => new Date(2027, 0, 2, 9) });
    const repository = id.read('2027-01-02').repositories[0]!.repository_id;
    id.close();
    let current = snapshot(at(20, 0, 1), [merged(5, at(19, 0, 1))], repository);
    let now = new Date(2027, 0, 1, 20, 1);
    const first = createFactoryDay({ env, activity: () => current, now: () => now });
    expect(first.read('2027-01-01').repositories[0]!.events).toMatchObject([{ kind: 'merged', pull_request: 5 }]);
    first.close();
    expect(JSON.parse(readFileSync(factoryRecordPath(env), 'utf8')).protocol).toBe(1);

    current = snapshot(at(8), [], repository);
    now = new Date(2027, 0, 2, 8, 1);
    const second = createFactoryDay({ env, activity: () => current, now: () => now });
    const today = second.read('2027-01-02');
    expect(today).toMatchObject({ previous: '2027-01-01', repositories: [{ merges_complete: true, merges_read_at: at(8), events: [], workers: [] }] });
    expect(second.read('2027-01-01').repositories[0]!.events).toHaveLength(1);
    expect(() => second.read('2027-01-03')).toThrow();
    second.close();
  });

  test('a day that runs is counted up to its last answer and names the time of it', () => {
    const { env } = setup();
    let current = snapshot(at(0), []);
    const source = createFactoryDay({ env, activity: () => current, now: () => new Date(2027, 0, 2, 12) });
    const repository = source.read('2027-01-02').repositories[0]!.repository_id;
    const count = (date = '2027-01-02') => { const row = source.read(date).repositories[0]!; return [row.merges_complete, row.merges_read_at]; };
    const answered = (when: string) => { current = snapshot(when, [], repository); return count(); };
    expect([answered(at(11)), answered(at(12))]).toEqual([[true, at(11)], [true, at(12)]]);
    // GitHub gave no new answer for too long.
    expect(answered(at(10, 29))).toEqual([false, at(10, 29)]);
    const health = (status: 'unavailable' | 'not_configured') => {
      current = snapshot(at(12), [], repository);
      current.repositories[0]!.sources[0] = { kind: 'github', status, reason: 'reason', observed_at: at(12) };
      return count();
    };
    // A project that never had a pull request has no merge to miss.
    expect([health('unavailable'), health('not_configured')]).toEqual([[false, null], [true, null]]);
    expect(count('2027-01-01')).toEqual([false, null]);
    // A remote that is gone does not prove what happened to the recorded work.
    current = snapshot(at(11, 30), [pull(1)], repository);
    count();
    expect(health('not_configured')).toEqual([false, null]);
    current = snapshot(at(12), [], repository);
    // A finished day needs an answer from after its end.
    const before = (answered: string) => { current = snapshot(answered, [], repository); return source.read('2027-01-01').repositories[0]!.merges_complete; };
    expect([before(at(23, 50, 1)), before(at(0, 5))]).toEqual([false, true]);
    current = snapshot(at(12), [], repository);
    // The latest healthy projection has dropped the prefix of the oldest permitted day.
    expect(source.read('2026-12-26').repositories[0]!.merges_complete).toBe(false);
    source.close();
  });

  test('a failed save preserves the in-memory observations and retries when disk recovers', () => {
    const { env, repo } = setup();
    const repository = repoHarnessRepoIdFor(repo.path);
    let current = snapshot(at(9, 1), [pull(1)], repository);
    let now = new Date(at(9, 1));
    const source = createFactoryDay({ env, activity: () => current, now: () => now });
    const path = factoryRecordPath(env);
    try {
      source.read('2027-01-02');
      const old = readFileSync(path);
      // A directory occupying the file path prevents atomic publication, even as root.
      rmSync(path);
      mkdirSync(path);
      current = snapshot(at(9, 31), [pull(1, { ci: 'failure' })], repository);
      now = new Date(at(9, 31));
      expect(source.read('2027-01-02').repositories[0]!.events.some(e => e.kind === 'check_failed')).toBe(true);
      rmSync(path, { recursive: true });
      writeFileSync(path, old);
      current = snapshot(at(10, 1), [pull(1, { ci: 'success' })], repository);
      now = new Date(at(10, 1));
      const events = source.read('2027-01-02').repositories[0]!.events;
      expect(events.filter(e => e.kind === 'check_failed' || e.kind === 'check_passed').map(e => e.kind)).toEqual(['check_failed', 'check_passed']);
      const persisted = decodeFactoryRecord(JSON.parse(readFileSync(path, 'utf8')));
      expect(events).toEqual(persisted.repositories[repository]!.events.map(event => ({ ...event, role: null, model: null })));
      expect(persisted.repositories[repository]!.events.every(event => !Object.hasOwn(event, 'role') && !Object.hasOwn(event, 'model'))).toBe(true);
    } finally { source.close(); }
  });

  test('a damaged record starts again and does not stop the page', () => {
    const { env } = setup();
    mkdirSync(join(env.REPO_HARNESS_HOME, 'operator'), { recursive: true });
    writeFileSync(factoryRecordPath(env), '{"protocol":1,');
    const source = createFactoryDay({ env, activity: () => snapshot(at(9), []), now: () => new Date(2027, 0, 2, 9) });
    expect(source.read('2027-01-02').previous).toBeNull();
    source.close();
  });
});
