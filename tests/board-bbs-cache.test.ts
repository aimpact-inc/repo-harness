import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_KIND, BOARD_PROTOCOL, type BoardItemV1, type BoardV1 } from '../src/core/board/board-contract';
import { observeBbs, type BbsObservationV1 } from '../src/core/board/bbs';
import { BBS_PROTOCOL, MAX_PARENTS } from '../src/core/board/bbs/contract';
import { ORCHESTRATOR_THREAD_ID } from '../src/core/board/mailbox';
import { openBbsCache, type BbsCache, type BbsObserver } from '../src/effects/board/bbs-cache';
import { mailboxClientRequestAsync } from '../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths';
import { seedHistoricalAssignment } from './helpers/mailbox-service-fixture';
import { startMailboxService } from '../src/effects/board/mailbox-service';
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

test('conversation resolution rejects a remote switch during the id lookup and a replaced registration', async () => {
  const f = fixture();
  const path = f.checkout('one');
  const { repos: [entry] } = readRepoHarnessRegistryStrictSnapshot({ env: f.env });
  const cache = f.open();
  const gh = join(f.env.HOME!, 'gh');
  f.env.REPO_HARNESS_GH_BIN = gh;
  writeFileSync(gh, `#!${process.execPath}
if (process.cwd() !== ${JSON.stringify(path)}) process.exit(1);
const fs = require('node:fs');
const config = fs.readFileSync('.git/config', 'utf8');
fs.writeFileSync('.git/config', config.replace('example/one.git', 'example/two.git'));
console.log(JSON.stringify({ id: 101 }));
`, { mode: 0o755 });
  expect(await cache.resolveConversation(entry!.id, signal)).toBeNull();

  writeFileSync(gh, `#!${process.execPath}\nconsole.log(JSON.stringify({ id: 102 }));\n`);
  const proof = await cache.resolveConversation(entry!.id, signal);
  expect(proof).toMatchObject({ operator_repository_id: entry!.id, repository_id: '102' });
  expect(JSON.stringify(proof)).not.toContain(path);
  expect(await cache.verifyConversation(proof!, signal)).toBe(true);
  f.unregister(path);
  expect(await cache.resolveConversation(entry!.id, signal)).toBeNull();
  registerRepoHarnessRepo(path, 'manual', { env: f.env, requireAdopted: false });
  expect(await cache.verifyConversation(proof!, signal)).toBe(false);
  const current = await cache.resolveConversation(entry!.id, signal);
  expect(current!.registration_id).not.toBe(proof!.registration_id);
  renameSync(path, path + '-away');
  expect(await cache.verifyConversation(current!, signal)).toBe(false);
  expect(await cache.resolveConversation(entry!.id, signal)).toBeNull();
});

test('conversation resolution uses a stored id offline only while its checkout proof matches', async () => {
  const f = fixture();
  const path = f.checkout('one');
  const { repos: [entry] } = readRepoHarnessRegistryStrictSnapshot({ env: f.env });
  f.env.REPO_HARNESS_GH_BIN = join(f.env.HOME!, 'gh');
  writeFileSync(f.env.REPO_HARNESS_GH_BIN, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
  const before = f.open();
  expect(await before.resolveConversation(entry!.id, signal)).toBeNull();
  const observer = await admit(before, path);
  await observer.publish(observation(observer, 1));
  const restarted = f.open();
  expect(await restarted.resolveConversation(entry!.id, signal)).toMatchObject({ repository_id: '101' });
  expect(restarted.readScope().registered).toEqual([]);
  gitExecFileSync(['-C', path, 'remote', 'set-url', 'origin', 'https://github.com/example/two.git'], { env: f.env });
  expect(await restarted.resolveConversation(entry!.id, signal)).toBeNull();
});

test.each(['bbs_context', 'bbs_match', 'bbs_home', 'grant_bbs_home', 'handoff', 'refresh'])(
  '%s rechecks a detached checkout without a delivery', async op => {
    const f = fixture();
    const path = f.checkout('one');
    const umask = process.umask();
    const service = await startMailboxService(f.env, { openBbsCache });
    try {
      const cache = service.bbsCache!;
      const supervisor = readFileSync(service.paths.supervisorKeyPath, 'utf8').trim();
      const rpc = (key: string, request: Record<string, unknown>) => mailboxClientRequestAsync(f.env, key, request);
      const getKey = async (request: Record<string, unknown>) => {
        const response = await rpc(supervisor, request);
        if (!response.ok) throw new Error(response.error);
        return (response.result as { key: string }).key;
      };
      const seat = seedHistoricalAssignment(service.paths.databasePath, { repository_id: '101', thread_id: ORCHESTRATOR_THREAD_ID,
        role: 'orchestrator', session_id: 'first' }).key;
      const observer = await admit(cache, path);
      await observer.publish(observation(observer, 2));
      observer.detach();
      const desktop = await getKey({ op: 'grant_bbs_home' });
      expect(await rpc(seat, { op: 'bbs_context' })).toMatchObject({ ok: true, result: { freshness: 'stale' } });
      expect(await rpc(desktop, { op: 'bbs_home' })).toMatchObject({
        ok: true, result: { repositories: [{ repository_id: '101', freshness: 'stale' }] },
      });
      const remove = op === 'bbs_match' || op === 'grant_bbs_home';
      const remote = (...args: string[]) => gitExecFileSync(['-C', path, 'remote', ...args], { env: f.env });
      if (remove) remote('remove', 'origin');
      else remote('set-url', 'origin', 'https://github.com/example/changed.git');
      if (op === 'handoff') {
        expect(await service.verifyBbsContext('101', signal)).toBe(false);
      } else if (op === 'refresh') {
        await cache.refresh(signal);
      } else {
        const key = op === 'bbs_home' ? desktop : op === 'grant_bbs_home' ? supervisor : seat;
        expect(await rpc(key, op === 'bbs_match' ? { op, tags: [privateText] } : { op })).toEqual({
          ok: false, error: op === 'bbs_home' ? 'mail_caller_unbound' : 'mail_scope_denied',
        });
      }
      expect(granted(cache)).toEqual([]);
      remote(remove ? 'add' : 'set-url', 'origin', 'https://github.com/example/one.git');
      await cache.refresh(signal);
      expect(granted(cache)).toEqual(['101']);
      expect(await rpc(desktop, { op: 'bbs_home' })).toEqual({ ok: false, error: 'mail_caller_unbound' });
      expect(await rpc(seat, { op: 'bbs_match', tags: [privateText] })).toMatchObject({ ok: true, result: { freshness: 'stale' } });
    } finally {
      await service.close();
      process.umask(umask);
    }
  });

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

test('a restored full journal protects the attached observer when an earlier handle detaches', async () => {
  const f = fixture();
  const repoRoot = f.checkout('one');
  const first = await admit(f.open(), repoRoot);
  const sample = observation(first, 1);
  const view = (parent: number) => ({ ...sample, parent, board: { ...sample.board!, parent: issue(parent) } });
  await first.publish(sample);
  const saved = JSON.parse(readFileSync(f.file, 'utf8'));
  const row = saved.repositories[0];
  for (const offset of numbers(MAX_PARENTS - 1)) row.journal = observeBbs(row.journal, view(PARENT + offset));
  writeFileSync(f.file, JSON.stringify(saved));

  const cache = f.open();
  const earlier = await admit(cache, repoRoot);
  const current = await admit(cache, repoRoot);
  earlier.detach();
  const next = PARENT + MAX_PARENTS;
  const incoming = await cache.admit({ repositoryId: 101, repoRoot, parent: next }, signal);
  const { cursor } = cache.context('101');
  await incoming.publish(view(next));
  expect(cache.home(['101']).repositories[0]!.parents.map(p => p.parent))
    .toEqual([PARENT, ...numbers(MAX_PARENTS).slice(1).map(offset => PARENT + offset)]);
  expect(() => cache.context('101', cursor)).toThrow('bbs_cursor_expired');
  await current.publish(sample);
  current.detach();
  incoming.detach();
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

test('a file of an earlier protocol counts as absent, and the next observation replaces it', async () => {
  const f = fixture();
  const path = f.checkout('one');
  const first = f.open();
  const before = await admit(first, path);
  await before.publish(observation(before, 2));
  const { cursor } = first.context('101');
  const old = JSON.parse(readFileSync(f.file, 'utf8'));
  // The rows of protocol 1 had no time, so this version cannot read them.
  const bytes = JSON.stringify({ protocol: 1, repositories: old.repositories.map((row: { journal: object }) =>
    ({ ...row, journal: { ...row.journal, protocol: 1, base: [{ kind: 'wait' }] } })) });
  writeFileSync(f.file, bytes);

  const cache = f.open();
  expect(cache.readScope().observed).toEqual([]);
  expect(() => cache.home(['101'])).toThrow('bbs_not_observed');
  expect(readFileSync(f.file, 'utf8')).toBe(bytes);
  const observer = await admit(cache, path);
  await observer.publish(observation(observer, 2));
  expect(() => cache.context('101', cursor)).toThrow('bbs_cursor_expired');
  expect(f.open().home(['101']).repositories[0]).toMatchObject({ freshness: 'stale', open_issues: 2 });
});

test('a corrupt journal refuses to open and keeps its bytes', async () => {
  const f = fixture();
  const cache = f.open();
  const observer = await admit(cache, f.checkout('one'));
  await observer.publish(observation(observer, 2));
  const skipped = JSON.parse(readFileSync(f.file, 'utf8'));
  skipped.repositories[0].journal.events.shift();
  for (const bytes of ['{', JSON.stringify(skipped), JSON.stringify({ protocol: BBS_PROTOCOL + 1, repositories: [] })]) {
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
