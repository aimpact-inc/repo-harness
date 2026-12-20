import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_KIND, BOARD_PROTOCOL, type BoardItemV1, type BoardV1 } from '../src/core/board/board-contract';
import type { BbsObservationV1 } from '../src/core/board/bbs';
import { openBbsCache, type BbsCache, type BbsObserver } from '../src/effects/board/bbs-cache';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths';
import { gitExecFileSync } from '../src/effects/git/runner';
import { acquireExclusiveDirectoryLock, type ExclusiveDirectoryLockHandle } from '../src/effects/locking/exclusive-directory-lock';
import { pruneRepoHarnessRegistry, readRepoHarnessRegistryStrictSnapshot, registerRepoHarnessRepo } from '../src/effects/repo-registry';

const PARENT = 10000;
const privateText = 'private-text';
const signal = new AbortController().signal;
const numbers = (size: number) => Array.from({ length: size }, (_, i) => i + 1);
const seqs = (records: readonly string[]) => records.map(record => JSON.parse(record).seq);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-bbs-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, REPO_HARNESS_HOME: join(root, 'home') };
  mkdirSync(env.REPO_HARNESS_HOME!, { mode: 0o700 });
  let lock: ExclusiveDirectoryLockHandle | undefined;
  cleanups.push(() => lock?.release());
  return {
    env,
    file: join(mailboxServicePaths(env).directory, 'bbs.json'),
    /** A restart releases the service lock and opens the persisted file again. */
    open(): BbsCache {
      lock?.release();
      lock = acquireExclusiveDirectoryLock(env.REPO_HARNESS_HOME!, 'mailbox/daemon.lock', { waitTimeoutMs: 250 });
      return openBbsCache({ env, lock });
    },
    checkout(name: string): string {
      const path = join(root, name);
      gitExecFileSync(['init', '-q', path], { env });
      gitExecFileSync(['-C', path, 'remote', 'add', 'origin', `https://github.com/example/${name}.git`], { env });
      registerRepoHarnessRepo(path, 'manual', { env, requireAdopted: false });
      return path;
    },
    unregister(path: string): void {
      const { registryRevision, repos } = readRepoHarnessRegistryStrictSnapshot({ env });
      pruneRepoHarnessRegistry({ env, apply: true, named: true, expectedRevision: registryRevision,
        repoIds: [repos.find(repo => repo.path === path)!.id] });
    },
  };
}

function issue(number: number): BoardItemV1 {
  return {
    number, title: privateText, url: `https://github.com/example/${privateText}`, state: 'open', labels: [], milestone: null,
    tier: null, blocked_by: [], claim: { status: 'none' }, claim_status: { status_kind: 'none' }, writer_completion: null,
    open_questions: { status: 'observed', questions: [] }, pull_requests: [], merge_hold: { status: 'none' },
  };
}

function observation(observer: BbsObserver, size: number, overrides: Partial<BbsObservationV1> = {}): BbsObservationV1 {
  const unavailable = { status: 'unavailable', reason: privateText } as const;
  const board: BoardV1 = {
    protocol: BOARD_PROTOCOL, kind: BOARD_KIND, observed_at: '2026-12-20T01:00:00.000Z', repository: 'example/one',
    default_branch: 'main', acceptance_merge: 'unknown', parent: issue(PARENT), plan: { status: 'absent', truncated: false },
    merge_hold: { status: 'none' }, items: numbers(size).map(issue), pull_requests: [],
    path_owners: { status: 'observed', owners: [] }, execution: unavailable, seat_liveness: unavailable, daily_run: unavailable,
    tooling: { hc: unavailable, herdr_app: { status: 'not_pinned' } },
    issue_bodies: { '1': { status: 'observed', body: privateText } },
  };
  return {
    repository_id: observer.repository_id, operator_repository_id: observer.operator_repository_id, parent: PARENT, board,
    freshness: 'fresh', counts: null, next_check_at: null, questions: [],
    facts: { issues: [{ issue: 1, tags: [privateText] }], owner_waits: [], issues_complete: true, waits_complete: true, merges_complete: true },
    ...overrides,
  };
}

/** The service rule: access needs the same pair of ids in both lists. */
function granted(cache: BbsCache): string[] {
  const { registered, observed } = cache.readScope();
  return registered.filter(row => observed.some(other =>
    other.repository_id === row.repository_id && other.registration_id === row.registration_id)).map(row => row.repository_id);
}

const admit = (cache: BbsCache, repoRoot: string, repositoryId = 101) => cache.admit({ repositoryId, repoRoot, parent: PARENT }, signal);

test('a restart keeps the cursor and returns the exact tail after one more event', async () => {
  const f = fixture();
  const path = f.checkout('one');
  const first = f.open();
  const observer = await admit(first, path);
  expect(first.readScope().registered).toHaveLength(1);
  expect(granted(first)).toEqual([]);
  await observer.publish(observation(observer, 23));
  expect(granted(first)).toEqual(['101']);

  const origin = first.context('101').cursor.replace(/^(v1\.101\.[^.]+)\..*$/u, '$1.0');
  const page = first.context('101', origin);
  expect(seqs(page.records)).toEqual(numbers(19));
  expect(page).toMatchObject({ freshness: 'fresh', more: true });

  const raw = readFileSync(f.file, 'utf8') + JSON.stringify([first.readScope(), first.home(['101']), page]);
  for (const secret of [privateText, path, 'github.com', 'example']) expect(raw).not.toContain(secret);
  expect(readdirSync(mailboxServicePaths(f.env).directory).filter(name => name.startsWith('bbs'))).toEqual(['bbs.json']);
  if (process.platform !== 'win32') expect(statSync(f.file).mode & 0o777).toBe(0o600);

  const second = f.open();
  expect(granted(second)).toEqual([]);
  await second.refresh(signal);
  expect(granted(second)).toEqual(['101']);
  expect(second.home(['101']).repositories[0]).toMatchObject({ freshness: 'stale', open_issues: 23 });
  expect(second.match('101', [privateText])).toMatchObject({ freshness: 'stale', suggestions: [] });
  const resumed = await admit(second, path);
  await resumed.publish(observation(resumed, 24));
  const tail = second.context('101', page.cursor);
  expect(seqs(tail.records)).toEqual([20, 21, 22, 23, 24, 25, 26]);
  expect(tail).toMatchObject({ freshness: 'fresh', more: false });
  expect(second.match('101', [privateText]).suggestions).toEqual([{ parent: PARENT, issue: 1, matches: 1 }]);
});

test('a refused observation or a failed write keeps the last valid rows and marks them stale', async () => {
  const f = fixture();
  const cache = f.open();
  const observer = await admit(cache, f.checkout('one'));
  await observer.publish(observation(observer, 2));
  const bytes = readFileSync(f.file);
  const { cursor } = cache.context('101');
  const kept = () => {
    expect(cache.context('101')).toMatchObject({ cursor, freshness: 'stale' });
    expect(readFileSync(f.file)).toEqual(bytes);
  };

  for (const wrong of [{ repository_id: '102' }, { operator_repository_id: 'repo_0000000000000000' }, { parent: 5 }]) {
    await expect(observer.publish(observation(observer, 3, wrong))).rejects.toThrow('bbs_invalid');
    kept();
  }
  renameSync(f.file, `${f.file}.saved`);
  mkdirSync(f.file);
  await expect(observer.publish(observation(observer, 3))).rejects.toThrow();
  rmSync(f.file, { recursive: true });
  renameSync(`${f.file}.saved`, f.file);
  kept();

  await observer.publish(observation(observer, 3));
  expect(seqs(cache.context('101', cursor).records)).toEqual([5]);
  expect(cache.context('101').freshness).toBe('fresh');
  observer.markStale();
  expect(cache.context('101').freshness).toBe('stale');
  await observer.publish(observation(observer, 3));
  const inFlight = observer.publish(observation(observer, 4));
  observer.detach();
  await expect(inFlight).rejects.toThrow('bbs_detached');
  expect(cache.context('101').freshness).toBe('stale');
});

test('a corrupt journal refuses to open and keeps its bytes', async () => {
  const f = fixture();
  const cache = f.open();
  const observer = await admit(cache, f.checkout('one'));
  await observer.publish(observation(observer, 2));
  const skipped = JSON.parse(readFileSync(f.file, 'utf8'));
  skipped.repositories[0].journal.events.shift();
  for (const bytes of ['{', JSON.stringify(skipped)]) {
    writeFileSync(f.file, bytes);
    expect(() => f.open()).toThrow('bbs_cache_invalid');
    expect(readFileSync(f.file, 'utf8')).toBe(bytes);
  }
});

test('a registration or checkout change stops access to that repository only', async () => {
  const f = fixture();
  const [one, two] = [f.checkout('one'), f.checkout('two')];
  const cache = f.open();
  const old = await admit(cache, one);
  await old.publish(observation(old, 2));
  const sibling = await admit(cache, two, 102);
  await sibling.publish(observation(sibling, 2));
  expect(granted(cache)).toEqual(['101', '102']);
  const { cursor } = cache.context('101');
  const before = cache.readScope();

  renameSync(one, `${one}-away`);
  expect(granted(cache)).toEqual(['102']);
  renameSync(`${one}-away`, one);
  expect(granted(cache)).toEqual(['101', '102']);

  f.unregister(one);
  expect(cache.readScope().authorizationRevision).toBeGreaterThan(before.authorizationRevision);
  expect(granted(cache)).toEqual(['102']);
  registerRepoHarnessRepo(one, 'manual', { env: f.env, requireAdopted: false });
  expect(granted(cache)).toEqual(['102']);
  await expect(old.publish(observation(old, 3))).rejects.toThrow('bbs_identity_unverified');

  const renewed = await admit(cache, one);
  expect(renewed.operator_repository_id).toBe(old.operator_repository_id);
  const registration = (rows: ReturnType<BbsCache['readScope']>['observed']) => rows.find(row => row.repository_id === '101')!.registration_id;
  const after = cache.readScope();
  expect(registration(after.observed)).toBe(registration(before.observed));
  expect(registration(after.registered)).not.toBe(registration(after.observed));
  expect(granted(cache)).toEqual(['102']);
  await renewed.publish(observation(renewed, 2));
  expect(granted(cache).sort()).toEqual(['101', '102']);
  expect(() => cache.context('101', cursor)).toThrow('bbs_cursor_expired');

  gitExecFileSync(['-C', one, 'remote', 'set-url', 'origin', 'https://github.com/example/three.git'], { env: f.env });
  await cache.refresh(signal);
  expect(granted(cache)).toEqual(['102']);
  await expect(renewed.publish(observation(renewed, 3))).rejects.toThrow('bbs_identity_unverified');
  const moved = await admit(cache, one, 103);
  await moved.publish(observation(moved, 1));
  expect(granted(cache).sort()).toEqual(['102', '103']);
  expect(cache.home(granted(cache)).repositories.map(card => card.repository_id)).toEqual(['102', '103']);
  expect(() => cache.context('101')).toThrow('bbs_not_observed');

  gitExecFileSync(['-C', one, 'remote', 'set-url', 'origin', 'https://github.com/example/four.git'], { env: f.env });
  const last = await admit(cache, one, 104);
  expect(granted(cache)).toEqual(['102']);
  await last.publish(observation(last, 1));
  expect(granted(cache).sort()).toEqual(['102', '104']);
});
