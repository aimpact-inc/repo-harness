import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectDevActivity, type DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { createGithubSource } from '../../src/effects/operator/pull-request-source';
import { collectBoardParentsThrough } from '../../src/effects/board/board-snapshot/parents';
import { lastLocalGitWork } from '../../src/effects/git/local-work';
import { createGithubPace, GITHUB_GAP_MS } from '../../src/effects/operator/github-pace';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const MINUTE = 60_000;
const START = Date.parse('2027-01-02T09:00:00.000Z');
const signal = () => new AbortController().signal;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

interface Pull { number: number; state: 'OPEN' | 'MERGED' | 'CLOSED'; updated: number; ci?: 'pending' | 'done' }

/** Registered projects, a clock that the test moves, and a GitHub that counts what it is asked. Only Git's own settings are real. */
function world(count: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pace-')));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const paths = Array.from({ length: count }, (_, index) => { const path = join(root, `p${index}`); mkdirSync(path); return path; });
  const at = new Date(START).toISOString();
  writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: paths.map(path => ({
    id: repoHarnessRepoIdFor(path), path, source: 'manual', registeredAt: at, lastSeenAt: at })) }));
  const log: string[] = [];
  const w = {
    env: { HOME: root, USERPROFILE: root, REPO_HARNESS_HOME: home } as NodeJS.ProcessEnv,
    ids: paths.map(repoHarnessRepoIdFor), now: START, share: 1, online: true,
    remote: new Map(paths.map((path, index) => [path, `acme/p${index}`])),
    pulls: new Map<string, Pull[]>(), worked: new Map<string, number>(),
  };
  const row = (github: string, pull: Pull) => {
    const time = new Date(pull.updated).toISOString();
    return {
      number: pull.number, title: `Pull ${pull.number}`, state: pull.state, isDraft: false, headRefName: `b${pull.number}`, baseRefName: 'main',
      url: `https://github.com/${github}/pull/${pull.number}`, createdAt: time, updatedAt: time, mergedAt: pull.state === 'MERGED' ? time : null,
      closedAt: pull.state === 'OPEN' ? null : time, mergeStateStatus: 'CLEAN', reviewDecision: '', changedFiles: 0, files: [], headRefOid: 'a'.repeat(40),
      statusCheckRollup: [{ __typename: 'CheckRun', status: pull.ci === 'pending' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: 'SUCCESS' }],
    };
  };
  const run: DevActivityProcessRunner = async (command, argv, { cwd }) => {
    if (command === 'git') {
      if (argv.includes('config')) {
        const { status, stdout } = spawnSync('git', argv, { cwd, encoding: 'utf8' });
        return status === 0 ? { ok: true, stdout } : { ok: false, code: 'failed' };
      }
      if (argv.includes('remote')) return { ok: true, stdout: `origin\thttps://github.com/${w.remote.get(cwd)}.git (fetch)\n` };
      return argv.includes('worktree') ? { ok: true, stdout: '' } : { ok: false, code: 'failed' };
    }
    if (argv[1] === 'rate_limit') return { ok: true, stdout: `${w.share}\n` };
    const kind = argv[0] === 'repo' ? 'name' : argv[0] === 'api' ? 'newest' : argv[argv.indexOf('--state') + 1]!;
    if (!w.online) { log.push(`${kind} lost`); return { ok: false, code: 'failed' }; }
    if (kind === 'name') {
      const github = w.remote.get(cwd)!;
      log.push(`name ${github}`);
      return { ok: true, stdout: JSON.stringify({ nameWithOwner: github, url: `https://github.com/${github}`, defaultBranchRef: { name: 'main' } }) };
    }
    const github = kind === 'newest' ? /^repos\/(.+)\/pulls/u.exec(argv[1]!)![1]! : argv[argv.indexOf('--repo') + 1]!.replace('github.com/', '');
    const pulls = [...(w.pulls.get(github) ?? [])].sort((left, right) => right.updated - left.updated);
    if (kind === 'newest') {
      const newest = pulls.slice(0, 1).map(pull => [pull.number, new Date(pull.updated).toISOString()]);
      const etag = `"${Buffer.from(JSON.stringify(newest)).toString('hex')}"`;
      const same = argv.includes(`If-None-Match: ${etag}`);
      log.push(`${same ? 'same' : 'newest'} ${github}`);
      return same ? { ok: false, code: 'failed', stdout: `HTTP/2.0 304 Not Modified\r\nEtag: ${etag}\r\n\r\n` }
        : { ok: true, stdout: `HTTP/2.0 200 OK\r\nEtag: ${etag}\r\n\r\n${JSON.stringify(newest)}` };
    }
    const since = argv.includes('--search') ? Date.parse(/:>=(\S+)/u.exec(argv[argv.indexOf('--search') + 1]!)![1]!) : 0;
    log.push(`${kind} ${github}${since === 0 ? '' : ` ${new Date(since).toISOString().slice(0, 10)}`}`);
    return { ok: true, stdout: JSON.stringify(pulls.filter(pull => pull.state.toLowerCase() === kind && pull.updated >= since).map(pull => row(github, pull))) };
  };
  const start = () => {
    const pace = createGithubPace({ env: w.env, run, now: () => w.now, last_work: path => w.worked.get(path) ?? 0 });
    const github_source = createGithubSource({ env: w.env, pace });
    return { pace, github_source, cycle: () => collectDevActivity({ env: w.env, run_process: run, now: () => w.now, max_concurrency: 1, github_source }) };
  };
  /** What GitHub was asked since the last call. */
  const asked = () => log.splice(0);
  return Object.assign(w, { paths, run, start, asked });
}

test('a project on the screen is read every 2 minutes, one with work every 5, any other once an hour', async () => {
  const w = world(3);
  const { pace, cycle } = w.start();
  w.worked.set(w.paths[1]!, START);
  for (let minute = 0; minute <= 60; minute += 1, w.now += MINUTE) {
    pace.viewed(w.ids[0]!);
    if (minute % 10 === 0) w.worked.set(w.paths[1]!, w.now);
    await cycle();
  }
  const asked = w.asked();
  const checks = (github: string) => asked.filter(line => /^(?:newest|same) /u.test(line) && line.endsWith(github)).length;
  expect(['acme/p0', 'acme/p1', 'acme/p2'].map(checks)).toEqual([31, 13, 2]);
  // Nothing changed, so GitHub sent each list once and counted one short question for each project.
  expect(asked.filter(line => !line.startsWith('same ')).sort()).toEqual(['acme/p0', 'acme/p1', 'acme/p2'].flatMap(github =>
    [`closed ${github} 2026-12-26`, `merged ${github} 2026-12-26`, `name ${github}`, `newest ${github}`, `open ${github}`]).sort());
});

test('a change reads the lists from the day of the last read, and the older rows stay', async () => {
  const w = world(1);
  const day = 24 * 60 * MINUTE;
  w.pulls.set('acme/p0', [{ number: 1, state: 'MERGED', updated: START - 3 * day }, { number: 2, state: 'OPEN', updated: START - day }]);
  const { pace, cycle } = w.start();
  pace.viewed(w.ids[0]!);
  await cycle();
  w.asked();
  w.now += 3 * MINUTE;
  pace.viewed(w.ids[0]!);
  w.pulls.get('acme/p0')![1] = { number: 2, state: 'MERGED', updated: w.now };
  const { items } = await cycle();
  expect(w.asked()).toEqual(['newest acme/p0', 'open acme/p0', 'merged acme/p0 2027-01-02', 'closed acme/p0 2027-01-02']);
  expect(items.map(item => [item.pull_request!.number, item.pull_request!.state]).sort()).toEqual([[1, 'merged'], [2, 'merged']]);
});

test('running checks are followed although the pull request itself does not change', async () => {
  const w = world(1);
  w.pulls.set('acme/p0', [{ number: 1, state: 'OPEN', updated: START - 60 * MINUTE, ci: 'pending' }]);
  const { pace, cycle } = w.start();
  const ci = async () => { pace.viewed(w.ids[0]!); return (await cycle()).items[0]!.pull_request!.ci; };
  expect(await ci()).toBe('pending');
  w.pulls.get('acme/p0')![0]!.ci = 'done';
  w.now += 2 * MINUTE;
  expect(await ci()).toBe('success');
  w.asked();
  w.now += 2 * MINUTE;
  await ci();
  expect(w.asked()).toEqual(['same acme/p0']);
});

test('a start and a lost network show the saved lists with their time, and a lost network is not asked each minute', async () => {
  const w = world(1);
  w.pulls.set('acme/p0', [{ number: 1, state: 'OPEN', updated: START - 60 * MINUTE }]);
  await w.start().cycle();
  w.asked();
  w.online = false;
  w.now += 90 * MINUTE;
  const { github_source, cycle } = w.start();
  expect(github_source.known(w.ids[0]!)).toBe('acme/p0');
  const snapshot = await cycle();
  expect(snapshot.items.map(item => item.pull_request!.number)).toEqual([1]);
  expect(snapshot.repositories[0]!.sources.find(source => source.kind === 'github')).toEqual({ kind: 'github', status: 'ok', reason: null, observed_at: new Date(START).toISOString() });
  for (let minute = 0; minute < 4; minute += 1) { w.now += MINUTE; await cycle(); }
  expect(w.asked()).toEqual(['newest lost']);
  w.online = true;
  w.now += MINUTE;
  expect((await cycle()).repositories[0]!.sources.find(source => source.kind === 'github')!.observed_at).toBe(new Date(w.now).toISOString());
});

test('another remote is seen at once, and the saved list of the earlier one is not shown', async () => {
  const w = world(1);
  w.pulls.set('acme/p0', [{ number: 1, state: 'OPEN', updated: START - 60 * MINUTE }]);
  const { cycle } = w.start();
  await cycle();
  w.remote.set(w.paths[0]!, 'acme/other');
  w.now += MINUTE;
  const snapshot = await cycle();
  expect(snapshot.repositories[0]!.github).toBe('acme/other');
  expect(snapshot.items).toEqual([]);
});

test('another default of gh is seen at once, and the earlier repository is no answer while GitHub is away', async () => {
  const w = world(1);
  const [path] = w.paths as [string];
  const git = (...argv: string[]) => expect(spawnSync('git', argv, { cwd: path }).status).toBe(0);
  git('init', '-q');
  git('config', 'remote.origin.gh-resolved', 'base');
  const { github_source, cycle } = w.start();
  await cycle();
  w.asked();
  w.now += MINUTE;
  await cycle();
  expect(w.asked()).toEqual([]);
  git('config', '--unset', 'remote.origin.gh-resolved');
  git('config', 'remote.upstream.gh-resolved', 'base');
  w.online = false;
  w.now += MINUTE;
  await cycle();
  expect(github_source.known(w.ids[0]!)).toBeUndefined();
  w.online = true;
  w.now += 10 * MINUTE;
  expect((await cycle()).repositories[0]!.github).toBe('acme/p0');
  expect(w.asked().filter(line => line.startsWith('name'))).toEqual(['name lost', 'name acme/p0']);
});

test('a low budget slows every project together, and the last part stays for the owner and the agents', async () => {
  const w = world(2);
  const { pace, cycle } = w.start();
  pace.viewed(w.ids[0]!);
  await cycle();
  expect(pace.gap([w.ids[0]!])).toBe(GITHUB_GAP_MS.open);
  w.share = 0.35;
  w.now += 2 * MINUTE;
  await cycle();
  expect(pace.gap([w.ids[0]!])).toBeCloseTo(2.5 * GITHUB_GAP_MS.open);
  expect(pace.gap([w.ids[1]!])).toBeCloseTo(2.5 * GITHUB_GAP_MS.quiet);
  w.share = 0.1;
  w.asked();
  for (let minute = 0; minute < 180; minute += 1) { w.now += MINUTE; pace.viewed(w.ids[0]!); await cycle(); }
  expect(w.asked()).toEqual([]);
  // A project that was never read has nothing to show, so the owner who opens it gets one read.
  expect(await pace.due([w.ids[0]!], null, signal())).toBe(true);
  expect(await pace.due([w.ids[1]!], null, signal())).toBe(false);
  w.share = 0.9;
  w.now += MINUTE;
  await cycle();
  expect(w.asked().sort()).toEqual(['same acme/p0', 'same acme/p1']);
});

test('many projects with work in them share one number of checks an hour', () => {
  const w = world(0);
  const pace = createGithubPace({ env: w.env, run: w.run, now: () => w.now, last_work: () => w.now });
  pace.projects(Array.from({ length: 20 }, (_, index) => ({ id: `p${index}`, path: `/p${index}` })));
  expect(pace.gap(['p0'])).toBe(10 * MINUTE);
});

test('local work is a moved HEAD of the checkout or of a worktree', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-work-')));
  roots.push(root);
  expect(lastLocalGitWork(root)).toBe(0);
  const logs = (at: string, seconds: number) => {
    mkdirSync(join(root, at, 'logs'), { recursive: true });
    appendFileSync(join(root, at, 'logs', 'HEAD'), 'x');
    utimesSync(join(root, at, 'logs', 'HEAD'), seconds, seconds);
  };
  logs('main/.git', 1000);
  expect(lastLocalGitWork(join(root, 'main'))).toBe(1_000_000);
  logs('main/.git/worktrees/wt', 2000);
  writeFileSync(join(root, 'main/.git/worktrees/wt/commondir'), '../..\n');
  mkdirSync(join(root, 'wt'));
  writeFileSync(join(root, 'wt', '.git'), `gitdir: ${join(root, 'main/.git/worktrees/wt')}\n`);
  expect(lastLocalGitWork(join(root, 'main'))).toBe(2_000_000);
  expect(lastLocalGitWork(join(root, 'wt'))).toBe(2_000_000);
});

test('the issue list of a project is read again only after an issue changed', () => {
  const asked: string[] = [];
  let version = 1;
  let now = START;
  const stores = new Map();
  const read = () => collectBoardParentsThrough({
    repo_root: '/fixture', host: {} as never, now: () => new Date(now),
    gh_runner: (args) => {
      if (args.includes('--include')) {
        const same = args.includes(`If-None-Match: "${version}"`);
        asked.push(same ? 'same' : 'newest');
        return same ? { status: 1, stdout: 'HTTP/2.0 304 Not Modified\r\n\r\n' } : { status: 0, stdout: `HTTP/2.0 200 OK\r\nETag: "${version}"\r\n\r\n[]` };
      }
      asked.push(args[3]!.includes('/issues') ? 'issues' : 'repository');
      return { status: 0, stdout: JSON.stringify(args[3]!.includes('/issues') ? [[]] : { id: 7, full_name: 'acme/p0', default_branch: 'main' }) };
    },
  }, stores);
  expect(read().observed_at).toBe(new Date(START).toISOString());
  now += 2 * MINUTE;
  expect(read().observed_at).toBe(new Date(now).toISOString());
  version = 2;
  read();
  now += 20 * MINUTE;
  read();
  expect(asked).toEqual(['newest', 'repository', 'issues', 'same', 'newest', 'repository', 'issues', 'newest', 'repository', 'issues']);
});
