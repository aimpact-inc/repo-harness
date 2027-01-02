import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { decodeDirectionSnapshot, type DirectionSnapshotV1 } from '../../src/core/operator/direction';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { replaceGoal } from '../../src/core/operator/whiteboard-edit';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { createWhiteboardStore, type WhiteboardStore } from '../../src/effects/operator/whiteboard-store';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const signal = () => new AbortController().signal;
const reason = { why: 'A test.', decided_by: 'pm' as const, affects: 'nothing' };

/** GitHub with the board of each repository. It answers a known tag with "the same", as GitHub does. */
function github() {
  const boards = new Map<string, { body: string; at: number; comments: string[] }>();
  const board = (name: string) => {
    if (!boards.has(name)) boards.set(name, { body: BOARD_TEXT, at: 0, comments: [] });
    return boards.get(name)!;
  };
  const world = {
    board, offline: false, lose: null as 'POST' | 'PATCH' | null, open: 1, calls: [] as string[], same: 0,
    /** Runs when GitHub gets a write and before it takes effect. `late`: no answer, and the write arrives when the test calls it. */
    hold: null as ((method: string) => Promise<void>) | null, late: null as (() => void)[] | null, refuse: false,
    /** Somebody else edits the issue. */
    edit(name: string, from: string, to: string) {
      const own = board(name);
      expect(own.body).toContain(from);
      own.body = own.body.replace(from, to);
      own.at += 1;
    },
  };
  const run: DevActivityProcessRunner = async (_command, argv) => {
    const method = argv[1] === '--method' ? argv[2]! : 'GET';
    const path = argv[argv[1] === '--method' ? 3 : 1]!;
    world.calls.push(`${method} ${path.replace(/\?.*$/u, '')}`);
    if (world.offline) return { ok: false, code: 'failed' };
    const [, owner, repo] = path.split('/');
    const own = board(`${owner}/${repo}`);
    const url = `https://github.com/${owner}/${repo}/issues/41`;
    const issue = () => ({ number: 41, title: 'Direction', url, updated_at: new Date(Date.UTC(2027, 0, 1, 0, 0, own.at)).toISOString(), body: own.body });
    if (method === 'GET' && path.includes('/comments?')) {
      const marker = /contains\("([^"]+)"\)/u.exec(argv[3]!)![1]!;
      return { ok: true, stdout: JSON.stringify({ count: own.comments.length, found: own.comments.flatMap((text, at) => (text.includes(marker) ? [`${url}#issuecomment-${at + 1}`] : [])) }) };
    }
    if (method === 'GET') {
      const tag = `W/"${own.at}-${world.open}"`;
      if (argv.includes(`If-None-Match: ${tag}`)) {
        world.same += 1;
        return { ok: false, code: 'failed', stdout: `HTTP/2.0 304 Not Modified\r\nEtag: ${tag}\r\n\r\n` };
      }
      return { ok: true, stdout: `HTTP/2.0 200 OK\r\nEtag: ${tag}\r\n\r\n${JSON.stringify(Array.from({ length: world.open }, issue))}\n` };
    }
    const { body } = JSON.parse(readFileSync(argv[argv.indexOf('--input') + 1]!, 'utf8')) as { body: string };
    if (world.refuse) return { ok: false, code: 'failed', stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{}' };
    await world.hold?.(method);
    const arrive = () => {
      own.at += 1;
      if (method === 'POST') own.comments.push(body);
      else own.body = body;
    };
    if (world.late !== null) {
      world.late.push(arrive);
      return { ok: false, code: 'timeout' };
    }
    arrive();
    if (world.lose === method) return { ok: false, code: 'timeout' };
    return { ok: true, stdout: JSON.stringify(method === 'POST' ? { url: `${url}#issuecomment-${own.comments.length}` } : issue()) };
  };
  return { world, run };
}

function machine(shared = github(), clock = { now: Date.UTC(2027, 0, 2) }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'whiteboard-local-')));
  homes.push(home);
  const { world, run } = shared;
  /** A new process on the same machine. */
  const start = (options: Partial<Parameters<typeof createWhiteboardStore>[0]> = {}) => createWhiteboardStore({
    env: { ...process.env, REPO_HARNESS_HOME: home }, run_process: run, read_github: id => `owner/${id}`, now: () => new Date(clock.now), ...options,
  });
  return { home, world, clock, start, shared };
}

const shown = (store: WhiteboardStore, id = 'a'): DirectionSnapshotV1 => {
  const read = store.local(id);
  if (read?.state !== 'ready') throw new Error(`no board: ${JSON.stringify(read)}`);
  // What the page decodes.
  return decodeDirectionSnapshot(JSON.parse(JSON.stringify(read.snapshot)));
};
const goalOf = (store: WhiteboardStore, id = 'a') => readBoardText(shown(store, id).issue.body).goal.sentence;
const setGoal = (store: WhiteboardStore, goal: string, id = 'a') => store.change(id, shown(store, id).issue.body, report => replaceGoal(shown(store, id).issue.body, goal, report), reason);
const edit = (store: WhiteboardStore, from: string, to: string, id = 'a') => store.change(id, shown(store, id).issue.body, () => {
  const { body } = shown(store, id).issue;
  expect(body).toContain(from);
  return body.replace(from, to);
}, reason);
const onGithub = (world: ReturnType<typeof github>['world'], id = 'a') => readBoardText(world.board(`owner/${id}`).body);

test('a new start shows the board at once, and without GitHub it stays', async () => {
  const m = machine();
  const first = m.start();
  expect(first.local('a')).toBeNull();
  expect((await first.open('a', signal())).state).toBe('ready');
  m.world.offline = true;
  const calls = m.world.calls.length;
  const second = m.start();
  expect(shown(second).issue.body).toBe(BOARD_TEXT);
  expect(shown(second).collected_at).toBe('2027-01-02T00:00:00.000Z');
  expect(m.world.calls).toHaveLength(calls);
  m.clock.now += 60 * 60_000;
  // A read that fails keeps the board and says when GitHub answered last.
  expect(await second.read('a', signal())).toMatchObject({ state: 'ready', snapshot: { collected_at: '2027-01-02T00:00:00.000Z' } });
  expect(await second.confirmed('a', signal())).toEqual({ state: 'unavailable', reason: 'github_unavailable' });
});

test('the same board costs nothing: GitHub only says that it is the same', async () => {
  const m = machine();
  await m.start().read('a', signal());
  m.clock.now += 1_000;
  const store = m.start();
  await store.read('a', signal());
  expect(m.world.same).toBe(1);
  expect(shown(store).collected_at).toBe('2027-01-02T00:00:01.000Z');
});

test('changes without a network are on the page at once, survive a restart and go out in order', async () => {
  const m = machine();
  const first = m.start();
  await first.read('a', signal());
  m.world.offline = true;
  expect(await setGoal(first, 'Goal one.')).toMatchObject({ ok: true });
  expect(await edit(first, 'queues notices', 'holds notices')).toMatchObject({ ok: true });
  expect(await setGoal(first, 'Goal two.')).toMatchObject({ ok: true });
  expect(goalOf(first)).toBe('Goal two.');
  await first.read('a', signal());
  expect(m.world.board('owner/a').comments).toEqual([]);

  const second = m.start();
  expect(goalOf(second)).toBe('Goal two.');
  expect(shown(second).local).toEqual({ waiting: 3, choices: [] });
  expect(second.waits('a')).toBe(true);
  m.world.offline = false;
  m.clock.now += 120_000;
  await second.read('a', signal());
  const { comments } = m.world.board('owner/a');
  expect(comments.map(text => /^Changed: (\S+)/mu.exec(text)?.[1])).toEqual(['goal', 'P13', 'goal']);
  // Each report is about its own change.
  expect(comments[2]).toContain('from "Goal one." to "Goal two."');
  expect(onGithub(m.world).goal).toEqual({ sentence: 'Goal two.', source: 'https://github.com/owner/a/issues/41#issuecomment-3' });
  expect(m.world.board('owner/a').body).not.toContain('#rh-change-');
  expect(shown(second).local).toBeUndefined();
  expect(shown(second).issue.body).toBe(m.world.board('owner/a').body);
  // It looks once more, when no other computer can still write an older text over it.
  expect(second.waits('a')).toBe(true);
  m.clock.now += 120_000;
  await second.read('a', signal());
  expect(second.waits('a')).toBe(false);
  expect(comments).toHaveLength(3);
});

test('an answer that was lost makes no second report and no second change', async () => {
  for (const lose of ['POST', 'PATCH'] as const) {
    const m = machine();
    const first = m.start();
    await first.read('a', signal());
    m.world.lose = lose;
    await setGoal(first, 'One goal.');
    await first.read('a', signal());
    m.world.lose = null;
    m.clock.now += 1_000;
    const second = m.start();
    await second.read('a', signal());
    await second.read('a', signal());
    expect(m.world.board('owner/a').comments).toHaveLength(1);
    expect(onGithub(m.world).goal).toEqual({ sentence: 'One goal.', source: 'https://github.com/owner/a/issues/41#issuecomment-1' });
    expect(shown(second).local).toBeUndefined();
  }
});

test('GitHub changed other words meanwhile: both changes stay', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  await setGoal(store, 'Mine.');
  m.world.edit('owner/a', 'queues notices', 'holds notices');
  await store.read('a', signal());
  expect(onGithub(m.world).goal.sentence).toBe('Mine.');
  expect(m.world.board('owner/a').body).toContain('holds notices');
  expect(shown(store).issue.body).toBe(m.world.board('owner/a').body);
  expect(shown(store).local).toBeUndefined();
});

test('GitHub changed the same words: both are kept and the owner takes one', async () => {
  for (const keep of ['mine', 'theirs'] as const) {
    const m = machine();
    const store = m.start();
    await store.read('a', signal());
    await setGoal(store, 'Mine.');
    await edit(store, 'queues notices', 'holds notices');
    m.world.edit('owner/a', 'Let one person steer many agents with little attention.', 'Theirs.');
    await store.read('a', signal());
    // The change that touches nothing of theirs is out.
    expect(m.world.board('owner/a').body).toContain('holds notices');
    expect(m.world.board('owner/a').comments).toHaveLength(1);
    const again = m.start();
    const { choices, waiting } = shown(again).local!;
    expect(waiting).toBe(0);
    expect(choices).toEqual([{ id: expect.any(String), kind: 'both_changed', unit: 'goal',
      mine: { id: null, title: null, text: 'Mine.', standing: null, parent: null }, theirs: { id: null, title: null, text: 'Theirs.', standing: null, parent: null } }]);
    expect(goalOf(again)).toBe('Theirs.');
    const { id } = shown(again).local!.choices[0]!;
    expect(await again.choose('a', { choice: id, keep })).toBe(true);
    expect(goalOf(again)).toBe(keep === 'mine' ? 'Mine.' : 'Theirs.');
    await again.read('a', signal());
    expect(onGithub(m.world).goal.sentence).toBe(keep === 'mine' ? 'Mine.' : 'Theirs.');
    expect(m.world.board('owner/a').comments).toHaveLength(keep === 'mine' ? 2 : 1);
    expect(shown(again).local).toBeUndefined();
    expect(await again.choose('a', { choice: id, keep })).toBe(false);
  }
});

test('an entry that GitHub took off and this machine changed is a choice, and an entry without its parent has no place', async () => {
  const line = '- **P14** [Assumed] M2 · [Manual trial](https://example.com/p14): The contract can be tested without live push.\n  Meets `capability.core.board`, `capability.gone`.\n';
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  await edit(store, 'without live push', 'with a push');
  await edit(store, '- **P7** [Open] M2', '- **A1** [Assumed] P14 · [Under it](https://example.com/a1): Hangs on P14.\n- **P7** [Open] M2');
  m.world.edit('owner/a', line, '');
  await store.read('a', signal());
  expect(shown(store).local?.choices.map(({ kind, mine, theirs }) => [kind, mine?.id, theirs])).toEqual([['both_changed', 'P14', null], ['not_fit', 'A1', null]]);
  expect(m.world.board('owner/a').comments).toEqual([]);
  // Words without a place can only leave.
  for (const { id } of shown(store).local!.choices) expect(await store.choose('a', { choice: id, keep: 'theirs' })).toBe(true);
  expect(shown(store).local).toBeUndefined();
});

test('a private text is refused before it is saved, and one that gets to the file anyway never becomes public', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  expect(await setGoal(store, `See ${m.home}/plan.`)).toEqual({ ok: false, code: 'private' });
  expect(await setGoal(store, 'Goal to send.')).toMatchObject({ ok: true });
  await edit(store, 'queues notices', 'holds notices');
  // The rules can become stricter between the change and the send.
  const [name] = readdirSync(join(m.home, 'operator', 'whiteboard-boards'));
  const path = join(m.home, 'operator', 'whiteboard-boards', name!);
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll('Goal to send.', 'Mail someone@example.com.'));
  await store.read('a', signal());
  expect(JSON.stringify([m.world.board('owner/a').comments, m.world.board('owner/a').body])).not.toContain('someone@example.com');
  expect(m.world.board('owner/a').body).toContain('holds notices');
  expect(shown(store).local).toMatchObject({ waiting: 0, choices: [{ kind: 'not_public', unit: 'goal' }] });
  const calls = m.world.calls.length;
  await store.read('a', signal());
  // It is not tried again: one read, no write.
  expect(m.world.calls.slice(calls)).toEqual(['GET repos/owner/a/issues']);
});

test('two projects keep their own boards, and a board that GitHub closed is not shown as the current one', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  await store.read('b', signal());
  await setGoal(store, 'Goal of a.');
  await setGoal(store, 'Goal of b.', 'b');
  await Promise.all([store.read('a', signal()), store.read('b', signal())]);
  expect(onGithub(m.world, 'a').goal.sentence).toBe('Goal of a.');
  expect(onGithub(m.world, 'b').goal.sentence).toBe('Goal of b.');
  m.world.open = 0;
  expect(await store.read('a', signal())).toEqual({ state: 'unavailable', reason: 'board_missing' });
  expect(m.start().local('a')).toEqual({ state: 'unavailable', reason: 'board_missing' });
  m.world.open = 1;
  expect((await store.read('a', signal())).state).toBe('ready');
});

test('two processes of one machine share the board and send a change once', async () => {
  const m = machine();
  const [page, pm] = [m.start(), m.start()];
  await page.read('a', signal());
  const { body } = shown(pm).issue;
  await setGoal(page, 'From the page.');
  // The PM still has the text before it.
  expect(await pm.change('a', body, () => body.replace('queues notices', 'holds notices'), reason)).toMatchObject({ ok: false, code: 'changed', text: shown(page).issue.body });
  await Promise.all([page.read('a', signal()), pm.read('a', signal())]);
  expect(m.world.board('owner/a').comments).toHaveLength(1);
  expect(shown(page)).toEqual(shown(pm));
});

test('a file that cannot be read is put aside and not written over', async () => {
  const m = machine();
  await m.start().read('a', signal());
  const folder = join(m.home, 'operator', 'whiteboard-boards');
  writeFileSync(join(folder, 'owner__a.json'), '{"protocol":1');
  const store = m.start();
  expect(store.local('a')).toBeNull();
  await store.read('a', signal());
  expect(shown(store).issue.body).toBe(BOARD_TEXT);
  const [aside] = readdirSync(folder).filter(name => name.includes('broken'));
  expect(readFileSync(join(folder, aside!), 'utf8')).toBe('{"protocol":1');
});

/** Two computers that both read the board before either of them writes it. */
async function atOnce(first: (store: WhiteboardStore) => Promise<unknown>, second: (store: WhiteboardStore) => Promise<unknown>) {
  const a = machine();
  const b = machine(a.shared, a.clock);
  const [one, two] = [a.start(), b.start()];
  await one.read('a', signal());
  await two.read('a', signal());
  await first(one);
  await second(two);
  const both = Promise.withResolvers<void>();
  let waiting = 0;
  a.world.hold = async (method) => {
    if (method !== 'PATCH') return;
    waiting += 1;
    if (waiting === 2) both.resolve();
    await both.promise;
  };
  await Promise.all([one.read('a', signal()), two.read('a', signal())]);
  a.world.hold = null;
  return { ...a, one, two, next: async (ms: number) => { a.clock.now += ms; await one.read('a', signal()); await two.read('a', signal()); } };
}

test('two computers that write at the same moment both keep their changes', async () => {
  const w = await atOnce(store => setGoal(store, 'From one.'), store => edit(store, 'queues notices', 'holds notices'));
  // GitHub has only the later write now, and each computer still watches over its own.
  const now = w.world.board('owner/a').body;
  expect([now.includes('From one.'), now.includes('holds notices')].filter(Boolean)).toHaveLength(1);
  expect([w.one.waits('a'), w.two.waits('a')]).toEqual([true, true]);
  await w.next(30_000);
  await w.next(30_000);
  expect(onGithub(w.world).goal.sentence).toBe('From one.');
  expect(w.world.board('owner/a').body).toContain('holds notices');
  // The report of a change that went back on the board is the one that it had.
  expect(w.world.board('owner/a').comments).toHaveLength(2);
  await w.next(120_000);
  await w.next(120_000);
  for (const store of [w.one, w.two]) {
    expect(store.waits('a')).toBe(false);
    expect(shown(store).local).toBeUndefined();
    expect(goalOf(store)).toBe('From one.');
  }
});

test('two computers that change the same words at the same moment: the one that lost shows both to its owner', async () => {
  const w = await atOnce(store => setGoal(store, 'From one.'), store => setGoal(store, 'From two.'));
  await w.next(30_000);
  const goal = onGithub(w.world).goal.sentence;
  const lost = goal === 'From one.' ? w.two : w.one;
  expect(shown(lost).local?.choices.map(({ kind, unit, mine, theirs }) => [kind, unit, mine?.text, theirs?.text]))
    .toEqual([['both_changed', 'goal', goal === 'From one.' ? 'From two.' : 'From one.', goal]]);
});

test('the owner can change the same words again at once, also back to the ones before', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  const before = goalOf(store);
  for (const goal of ['Second.', before, 'Third.', before]) {
    await setGoal(store, goal);
    await store.read('a', signal());
    m.clock.now += 1_000;
    await store.read('a', signal());
    expect(onGithub(m.world).goal.sentence).toBe(goal);
    expect(shown(store).local).toBeUndefined();
  }
  expect(m.world.board('owner/a').comments).toHaveLength(4);
});

test('a later undo on GitHub stands', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  await edit(store, 'queues notices', 'holds notices');
  await store.read('a', signal());
  m.clock.now += 120_000;
  await store.read('a', signal());
  expect(store.waits('a')).toBe(false);
  m.world.board('owner/a').at += 600;
  m.world.edit('owner/a', 'holds notices', 'queues notices');
  await store.read('a', signal());
  expect(m.world.board('owner/a').body).toContain('queues notices');
  // It can also be an older text that arrived late, so the owner sees it once. GitHub's words stand.
  const { waiting, choices } = shown(store).local!;
  expect([waiting, choices.map(({ kind, unit }) => [kind, unit])]).toEqual([0, [['both_changed', 'item']]]);
  await store.choose('a', { choice: choices[0]!.id, keep: 'theirs' });
  await store.read('a', signal());
  expect(shown(store).local).toBeUndefined();
  // After a day it is an ordinary edit.
  await edit(store, 'queues notices', 'keeps notices');
  await store.read('a', signal());
  m.clock.now += 25 * 60 * 60_000;
  await store.read('a', signal());
  m.world.edit('owner/a', 'keeps notices', 'queues notices');
  await store.read('a', signal());
  expect(shown(store).local).toBeUndefined();
});

test('an unanswered PATCH is never replayed after restart, changed shared text or keeper expiry', async () => {
  const a = machine(), b = machine(a.shared, a.clock);
  const one = a.start(), two = b.start();
  await one.read('a', signal()); await two.read('a', signal());
  const change = await setGoal(one, 'From one.');
  if (!change.ok) throw new Error('fixture change refused');
  a.world.hold = async method => { if (method === 'PATCH') a.world.late = []; };
  await one.read('a', signal());
  const [arrive] = a.world.late!;
  a.world.hold = null; a.world.late = null;
  expect(one.outcome('a', change.id).state).toBe('unknown');
  const restart = a.start();
  await restart.read('a', signal());
  expect(a.world.calls.filter(call => call.startsWith('PATCH'))).toHaveLength(1);
  await edit(two, 'queues notices', 'holds notices'); await two.read('a', signal());
  expect(a.world.board('owner/a').body).toContain('holds notices');
  a.clock.now += 25 * 60 * 60_000;
  await restart.read('a', signal()); await two.read('a', signal());
  // B's independent write is the only other submission. A still has its exact unacknowledged record.
  expect(a.world.calls.filter(call => call.startsWith('PATCH'))).toHaveLength(2);
  expect(a.world.board('owner/a').body).toContain('holds notices');
  expect(restart.outcome('a', change.id).state).toBe('unknown');
  expect(shown(restart).local).toMatchObject({ waiting: 1, choices: [{ kind: 'body_not_answered', unit: 'goal' }] });
  expect(await restart.choose('a', { choice: change.id, keep: 'mine' })).toBe(false);
  const confirmed = await restart.confirmed('a', signal());
  expect(confirmed.state === 'ready' && confirmed.snapshot.issue.body).toContain('holds notices');
  expect(confirmed.state === 'ready' && confirmed.snapshot.local).toBeUndefined();
  // The single original may still arrive: GitHub has no CAS. Exact readback settles A, never creates a second stale PATCH.
  a.world.board('owner/a').at += 25 * 60 * 60;
  arrive!(); await restart.read('a', signal());
  expect(restart.outcome('a', change.id).state).toBe('sent');
  expect(onGithub(a.world).goal.sentence).toBe('From one.');
  expect(a.world.calls.filter(call => call.startsWith('PATCH'))).toHaveLength(2);
});

test('a pre-marker queued change with no accepted report completes after posting or recovering it', async () => {
  for (const recover of [false, true]) {
    const m = machine(); const store = m.start();
    await store.read('a', signal());
    const change = await setGoal(store, 'Earlier unsent draft.');
    if (!change.ok) throw new Error('fixture change refused');
    if (recover) {
      m.world.lose = 'POST';
      await store.read('a', signal());
      m.world.lose = null;
      expect(m.world.board('owner/a').comments).toHaveLength(1);
    }
    const path = join(m.home, 'operator', 'whiteboard-boards', 'owner__a.json');
    const before = JSON.parse(readFileSync(path, 'utf8'));
    expect(before.pending[0].report).toBeNull();
    delete before.pending[0].patch; // The actual pre-marker disk shape, either queued or report response lost.
    writeFileSync(path, JSON.stringify(before));
    const restarted = m.start();
    await restarted.read('a', signal());
    expect(restarted.outcome('a', change.id).state).toBe('sent');
    expect(onGithub(m.world).goal.sentence).toBe('Earlier unsent draft.');
    expect(m.world.board('owner/a').comments).toHaveLength(1);
    expect(m.world.calls.filter(call => call.startsWith('POST'))).toHaveLength(1);
    expect(m.world.calls.filter(call => call.startsWith('PATCH'))).toHaveLength(1);
    expect(shown(restarted).local).toBeUndefined();
  }
});

test('a pre-fix pending report does not prove its body was never submitted, and stays readable', async () => {
  const m = machine(); const store = m.start();
  await store.read('a', signal());
  const change = await setGoal(store, 'Earlier pending.');
  if (!change.ok) throw new Error('fixture change refused');
  m.world.hold = async method => { if (method === 'PATCH') m.world.late = []; };
  await store.read('a', signal()); m.world.hold = null; m.world.late = null;
  const path = join(m.home, 'operator', 'whiteboard-boards', 'owner__a.json');
  const before = JSON.parse(readFileSync(path, 'utf8'));
  delete before.pending[0].patch; // This is the exact shape the just-merged version persisted.
  writeFileSync(path, JSON.stringify(before));
  const restarted = m.start();
  expect(goalOf(restarted)).toBe('Earlier pending.');
  m.world.edit('owner/a', 'queues notices', 'holds notices');
  await restarted.read('a', signal());
  expect(restarted.outcome('a', change.id).state).toBe('unknown');
  expect(m.world.calls.filter(call => call.startsWith('PATCH'))).toHaveLength(1);
  expect(shown(restarted).local).toMatchObject({ waiting: 1, choices: [{ kind: 'body_not_answered' }] });
});

test('a change whose report is out is checked again before each write', async () => {
  const m = machine();
  let refuse = true;
  const run: DevActivityProcessRunner = async (command, argv, options) => argv[2] === 'PATCH' && refuse
    ? { ok: false, code: 'failed', stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{}' } : m.shared.run(command, argv, options);
  const store = m.start({ run_process: run });
  await store.read('a', signal());
  await setGoal(store, 'Goal to send.');
  // Explicit refusal proves the first body write did not take effect, so a retry is safe.
  await store.read('a', signal());
  refuse = false;
  const folder = join(m.home, 'operator', 'whiteboard-boards');
  const path = join(folder, readdirSync(folder)[0]!);
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll('Goal to send.', 'Mail someone@example.com.'));
  await m.start().read('a', signal());
  const { body, comments } = m.world.board('owner/a');
  expect(JSON.stringify([body, comments])).not.toContain('someone@example.com');
  expect(shown(store).local).toMatchObject({ waiting: 0, choices: [{ kind: 'not_public', unit: 'goal' }] });
  // The report is out already, and a note takes it back.
  expect(comments).toEqual([expect.stringContaining('Goal to send.'), 'The change in https://github.com/owner/a/issues/41#issuecomment-1 did not go on the whiteboard.']);
});

test('the confirmed board is the one on GitHub, not the one that still waits here', async () => {
  const m = machine();
  const store = m.start();
  await store.read('a', signal());
  await setGoal(store, 'Only here.');
  m.world.refuse = true;
  const confirmed = await store.confirmed('a', signal());
  expect(confirmed.state === 'ready' && confirmed.snapshot.issue.body).toBe(m.world.board('owner/a').body);
  expect(confirmed.state === 'ready' && confirmed.snapshot.local).toBeUndefined();
  expect(goalOf(store)).toBe('Only here.');
  expect(shown(store).local).toEqual({ waiting: 1, choices: [] });
  // GitHub said no, so the same report can go out again.
  m.world.refuse = false;
  await store.read('a', signal());
  expect(m.world.board('owner/a').comments).toHaveLength(1);
  expect(onGithub(m.world).goal.sentence).toBe('Only here.');
});

test('a report without an answer is never sent again by itself, also when it arrives late', async () => {
  for (const again of [false, true]) {
    const m = machine();
    const store = m.start();
    await store.read('a', signal());
    await setGoal(store, 'One goal.');
    m.world.late = [];
    await store.read('a', signal());
    const [arrive] = m.world.late;
    m.world.late = null;
    for (const wait of [61_000, 300_000, 3_600_000]) {
      m.clock.now += wait;
      await store.read('a', signal());
      expect(m.world.calls.filter(call => call.startsWith('POST'))).toHaveLength(1);
    }
    const { waiting, choices } = shown(store).local!;
    expect([waiting, choices.map(({ kind, unit, mine }) => [kind, unit, mine?.text])]).toEqual([1, [['not_answered', 'goal', 'One goal.']]]);
    expect(goalOf(store)).toBe('One goal.');
    if (again) expect(await store.choose('a', { choice: choices[0]!.id, keep: 'mine' })).toBe(true);
    else arrive!();
    await store.read('a', signal());
    expect(m.world.board('owner/a').comments).toHaveLength(1);
    expect(onGithub(m.world).goal.sentence).toBe('One goal.');
    expect(shown(store).local).toBeUndefined();
  }
});
