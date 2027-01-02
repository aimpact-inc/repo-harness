import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeDirectionSnapshot, directionRoutePath, type DirectionSnapshotV1 } from '../../src/core/operator/direction';
import { unavailableDevActivitySnapshot } from '../../src/core/dev-activity/decode';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { startDirectionCollector, type DirectionCollectorHandle, type DirectionCollectorOptions, type DirectionRepositoryCache } from '../../src/effects/operator/direction-collector';
import { startOperatorServer } from '../../src/effects/operator/server';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const cleanup: string[] = [];
const collectors: DirectionCollectorHandle[] = [];
afterEach(async () => {
  for (const collector of collectors.splice(0)) await collector.close();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const collect = (options: DirectionCollectorOptions) => {
  const store = createWhiteboardStore(options);
  return startDirectionCollector(options, ({ id, signal }) => store.read(id, signal));
};

const AT = '2026-12-30T01:00:00.000Z';
const issue = (number: number, repository = 'owner/repo') =>
  ({ number, title: 'Project direction', url: `https://github.com/${repository}/issues/${number}`, updated_at: '2026-12-30T00:00:00Z', body: '## Overall v1\n' });

function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'direction-'))); cleanup.push(parent);
  const repo = join(parent, 'repo'), home = join(parent, 'home');
  mkdirSync(repo); mkdirSync(home);
  const id = repoHarnessRepoIdFor(repo);
  writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [
    { id, path: repo, source: 'adopt', registeredAt: AT, lastSeenAt: AT },
  ] }));
  return { id, home, env: { ...process.env, REPO_HARNESS_HOME: home } };
}

async function read(f: ReturnType<typeof fixture>, answer: unknown, ...name: [github?: string | null]) {
  const github = name.length === 0 ? 'owner/repo' : name[0];
  const calls: { argv: readonly string[]; cwd: string }[] = [];
  const run: DevActivityProcessRunner = async (command, argv, options) => {
    calls.push({ argv: [command, ...argv], cwd: options.cwd });
    return answer === null ? { ok: false, code: 'failed' } : { ok: true, stdout: typeof answer === 'string' ? answer : JSON.stringify(answer) };
  };
  const handle = collect({ env: f.env, read_github: () => github, run_process: run, now: () => new Date(AT) });
  collectors.push(handle);
  const first = handle.read(f.id);
  await handle.settled();
  return { first, cache: handle.read(f.id), other: handle.read('repo-other'), calls };
}

test('serves the text of the one open issue with the board label', async () => {
  const f = fixture();
  const { first, cache, other, calls } = await read(f, [issue(41)]);
  expect(first).toEqual({ state: 'unavailable', reason: 'direction_pending' });
  expect(cache).toEqual({ state: 'ready', snapshot: { protocol: 1, kind: 'operator_direction', repository_id: f.id, collected_at: AT, issue: issue(41) } });
  expect(other).toEqual({ state: 'unavailable', reason: 'repository_not_found' });
  // One GET in the repo-harness home: no write, and no process in the user's repository.
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(f.home);
  expect(calls[0]!.argv.slice(0, 3)).toEqual(['gh', 'api', 'repos/owner/repo/issues?state=open&labels=whiteboard&per_page=100']);
  expect(calls[0]!.argv.some(arg => /^(?:-X|--method|-f|-F|--input)/u.test(arg))).toBe(false);
});

test('never picks a board: none, several, a failed read and a foreign answer each have a reason', async () => {
  const f = fixture();
  for (const [answer, reason] of [
    [[], 'board_missing'],
    [[issue(41), issue(42)], 'board_ambiguous'],
    [null, 'github_unavailable'],
    ['not json', 'github_unavailable'],
    [{ message: 'Not Found' }, 'github_unavailable'],
    [[issue(41, 'other/repo')], 'direction_invalid'],
    [[{ ...issue(41), body: 1 }], 'direction_invalid'],
  ] as const) {
    expect((await read(f, answer)).cache).toEqual({ state: 'unavailable', reason });
  }
});

test('asks GitHub nothing until Dev Activity names the repository', async () => {
  const f = fixture();
  for (const [github, reason] of [[null, 'github_unknown'], [undefined, 'direction_pending']] as const) {
    const { cache, calls } = await read(f, [issue(41)], github);
    expect(cache).toEqual({ state: 'unavailable', reason });
    expect(calls).toHaveLength(0);
  }
});

test('serves a board while the read of another repository still runs', async () => {
  const f = fixture();
  const slow = 'repo-slow';
  const registry = JSON.parse(readFileSync(join(f.home, 'registered-repos.json'), 'utf8'));
  const second = join(f.home, 'second');
  mkdirSync(second);
  const secondId = repoHarnessRepoIdFor(second);
  registry.repos.push({ ...registry.repos[0], id: secondId, path: second });
  writeFileSync(join(f.home, 'registered-repos.json'), JSON.stringify(registry));
  const held = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const handle = collect({
    env: f.env, now: () => new Date(AT),
    read_github: id => (id === f.id ? 'owner/repo' : `owner/${slow}`),
    run_process: async (_command, argv) => {
      if (argv[1]!.includes(slow)) { asked.resolve(); await held.promise; }
      return { ok: true, stdout: JSON.stringify([issue(41, argv[1]!.includes(slow) ? `owner/${slow}` : 'owner/repo')]) };
    },
  });
  collectors.push(handle);
  await asked.promise;
  // The slow read is held, so this board can only come from its own read. Without that, the test ends by its timeout.
  while (handle.read(f.id).state !== 'ready') await Bun.sleep(1);
  expect(handle.read(secondId)).toEqual({ state: 'unavailable', reason: 'direction_pending' });
  held.resolve();
  await handle.settled();
  expect(handle.read(secondId).state).toBe('ready');
});

test('an injected activity reader names the repositories of the resident collector', async () => {
  const f = fixture();
  const bin = join(f.home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify([issue(41)])}\nEOF\n`, { mode: 0o755 });
  const registryPath = join(f.home, 'registered-repos.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  const second = join(f.home, 'second');
  mkdirSync(second);
  const secondId = repoHarnessRepoIdFor(second);
  writeFileSync(registryPath, JSON.stringify({ ...registry, repos: [...registry.repos, { ...registry.repos[0], id: secondId, path: second }] }));
  const activity = { ...unavailableDevActivitySnapshot(), status: 'ready' as const, collected_at: AT,
    repositories: [{ repository_id: f.id, display_name: 'repo', github: 'owner/repo', default_branch: 'main', sources: [] }] };
  const server = await startOperatorServer({
    port: 0, env: { ...f.env, PATH: `${bin}:${process.env.PATH}` }, direction_collector: true, read_dev_activity: () => activity,
  });
  try {
    let answer = await fetch(`${server.url}${directionRoutePath(f.id)}`);
    while (answer.status !== 200) {
      await Bun.sleep(5);
      answer = await fetch(`${server.url}${directionRoutePath(f.id)}`);
    }
    expect((await answer.json() as DirectionSnapshotV1).issue.number).toBe(41);
    // The collected snapshot leaves this one out, so its name does not stay pending.
    const left = await fetch(`${server.url}${directionRoutePath(secondId)}`);
    expect((await left.json() as { error: { code: string } }).error.code).toBe('github_unknown');
  } finally { await server.close(); }
});

test('an answer ends with its registration and with the GitHub name that it was read from', async () => {
  const f = fixture();
  const registryPath = join(f.home, 'registered-repos.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  const second = join(f.home, 'second');
  mkdirSync(second);
  const secondId = repoHarnessRepoIdFor(second);
  const both = [...registry.repos, { ...registry.repos[0], id: secondId, path: second }];
  const register = (repos: unknown) => writeFileSync(registryPath, JSON.stringify({ ...registry, repos }));
  // The name of the second repository never arrives, so every cycle is a retry that keeps the older answers.
  let name = 'owner/repo';
  const asked: string[] = [];
  const held = Promise.withResolvers<void>();
  const handle = collect({
    env: f.env, now: () => new Date(AT), interval_ms: 1,
    read_github: id => (id === f.id ? name : undefined),
    run_process: async () => {
      asked.push(name);
      if (name === 'owner/other') await held.promise;
      return { ok: true, stdout: JSON.stringify([issue(41, name)]) };
    },
  });
  collectors.push(handle);
  register(both);
  const until = async (state: () => boolean) => { while (!state()) await Bun.sleep(1); };
  await until(() => handle.read(f.id).state === 'ready');
  name = 'owner/other';
  // The old board is gone before GitHub answers for the new name.
  await until(() => asked.length === 2);
  expect(handle.read(f.id)).toEqual({ state: 'unavailable', reason: 'direction_pending' });
  held.resolve();
  await until(() => handle.read(f.id).state === 'ready' && (handle.read(f.id) as { snapshot: DirectionSnapshotV1 }).snapshot.issue.url.includes('/other/'));
  // One question for each name: a retry does not ask again.
  expect(asked).toEqual(['owner/repo', 'owner/other']);
  register(both.slice(1));
  await until(() => handle.read(f.id).state !== 'ready');
  expect(handle.read(f.id)).toEqual({ state: 'unavailable', reason: 'direction_pending' });
});

test('the decoder refuses another key set, a URL of another issue and a text over the limit', () => {
  const snapshot: DirectionSnapshotV1 = { protocol: 1, kind: 'operator_direction', repository_id: 'repo-a', collected_at: AT, issue: issue(41) };
  expect(decodeDirectionSnapshot(snapshot)).toBe(snapshot);
  for (const bad of [
    { ...snapshot, extra: 1 },
    { ...snapshot, issue: { ...issue(41), number: 42 } },
    { ...snapshot, issue: { ...issue(41), url: 'http://github.com/owner/repo/issues/41' } },
    { ...snapshot, issue: { ...issue(41), body: 'x'.repeat(65_537) } },
  ]) expect(() => decodeDirectionSnapshot(bad)).toThrow('direction snapshot invalid');
});

test('the route serves only the cache and maps each unavailable state to its status', async () => {
  const snapshot: DirectionSnapshotV1 = { protocol: 1, kind: 'operator_direction', repository_id: 'repo-a', collected_at: AT, issue: issue(41) };
  let cache: DirectionRepositoryCache = { state: 'ready', snapshot };
  const server = await startOperatorServer({ port: 0, read_direction: () => cache });
  const url = `${server.url}${directionRoutePath('repo-a')}`;
  try {
    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(snapshot);
    expect((await fetch(`${url}?issue=1`)).status).toBe(400);
    expect((await fetch(url, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
    for (const [next, status, code] of [
      [{ state: 'unavailable', reason: 'board_missing' }, 404, 'board_missing'],
      [{ state: 'unavailable', reason: 'board_ambiguous' }, 409, 'board_ambiguous'],
      [{ state: 'unavailable', reason: 'github_unavailable' }, 503, 'github_unavailable'],
      // A cached board that fails the decoder is refused, not sent.
      [{ state: 'ready', snapshot: { ...snapshot, protocol: 2 } }, 503, 'direction_invalid'],
    ] as const) {
      cache = next as DirectionRepositoryCache;
      const answer = await fetch(url);
      expect(answer.status).toBe(status);
      expect((await answer.json() as { error: { code: string } }).error.code).toBe(code);
    }
  } finally { await server.close(); }
});
