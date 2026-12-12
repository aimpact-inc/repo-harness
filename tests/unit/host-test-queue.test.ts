import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  enterHostTestQueue,
  HOST_TEST_QUEUE_HOLDER_ENV,
  HOST_TEST_QUEUE_SLOTS_ENV,
  isHostTestQueueHolder,
  readHostTestQueueState,
  resolveHostTestQueueSlots,
  testGroupHasLiveMembers,
  type HostTestQueueHandle,
  type HostTestRunKind,
} from '../../src/effects/locking/host-test-queue.ts';

const ROOT = resolve(import.meta.dir, '../..');
const roots: string[] = [];

function queueEnv(slots?: number): NodeJS.ProcessEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-host-test-queue-')));
  roots.push(root);
  return {
    REPO_HARNESS_HOME: join(root, '.repo-harness'),
    ...(slots === undefined ? {} : { [HOST_TEST_QUEUE_SLOTS_ENV]: String(slots) }),
  };
}

function enter(
  env: NodeJS.ProcessEnv,
  kind: HostTestRunKind,
  label: string,
  onStaleReclaim?: (lockPath: string) => void,
): Promise<HostTestQueueHandle> {
  return enterHostTestQueue({ kind, cwd: ROOT, command: [label] }, { env, pollMs: 10, onStaleReclaim });
}

async function until<T>(read: () => T | null | undefined): Promise<T> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error('condition not reached');
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('host test queue', () => {
  test.each(['ESRCH', 'EPERM', 'EINVAL', undefined])('process liveness: group probe %s controls queue state and preserves tickets on error', async code => {
    const env = queueEnv(), pid = 2_147_483_647, pgid = pid - 1;
    const directory = join(env.REPO_HARNESS_HOME!, 'host-test-queue', 'tickets');
    mkdirSync(directory, { recursive: true });
    const ticket = join(directory, '0-holder.json');
    writeFileSync(ticket, JSON.stringify({ token: 'holder', pid, start_time: 'exited', kind: 'full', cwd: ROOT,
      command: ['holder'], enqueued_at: new Date().toISOString(), acquired_at: null, lock_token: null, pgid }));
    const originalKill = process.kill;
    const error = Object.assign(new Error('group probe failed'), { code });
    const probe = spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid && signal === 0) throw Object.assign(new Error('wrapper exited'), { code: 'ESRCH' });
      if (target === -pgid && signal === 0) throw error;
      return originalKill(target, signal);
    });
    try {
      if (code === 'ESRCH' || code === 'EPERM') {
        expect(readHostTestQueueState(env).waiting[0]?.liveness).toBe(code === 'ESRCH' ? 'dead' : 'live');
      } else {
        expect(() => readHostTestQueueState(env)).toThrow(error);
        await expect(enter(env, 'affected', 'next')).rejects.toThrow(error);
        expect(existsSync(ticket)).toBe(true);
      }
    } finally { probe.mockRestore(); }
  });

  test('slot limit defaults from CPU count, honors env override and rejects invalid values', () => {
    expect(resolveHostTestQueueSlots({}, 1)).toBe(1);
    expect(resolveHostTestQueueSlots({}, 3)).toBe(1);
    expect(resolveHostTestQueueSlots({}, 4)).toBe(1);
    expect(resolveHostTestQueueSlots({}, 8)).toBe(2);
    expect(resolveHostTestQueueSlots({}, 12)).toBe(3);
    expect(resolveHostTestQueueSlots({}, 16)).toBe(4);
    expect(resolveHostTestQueueSlots({ [HOST_TEST_QUEUE_SLOTS_ENV]: '' }, 8)).toBe(2);
    expect(resolveHostTestQueueSlots({ [HOST_TEST_QUEUE_SLOTS_ENV]: '2' }, 16)).toBe(2);
    for (const invalid of ['0', '-1', '2.5', 'abc']) {
      expect(() => resolveHostTestQueueSlots({ [HOST_TEST_QUEUE_SLOTS_ENV]: invalid }, 8)).toThrow(HOST_TEST_QUEUE_SLOTS_ENV);
    }
  });

  test('a free queue grants the run, shows its holder and is free after release', async () => {
    const env = queueEnv();
    const handle = await enter(env, 'affected', 'first');
    const state = readHostTestQueueState(env);
    expect(state.holders).toHaveLength(1);
    expect(state.holders[0]?.pid).toBe(process.pid);
    expect(state.holders[0]?.command).toEqual(['first']);
    expect(state.holders[0]?.acquiredAt).not.toBeNull();
    expect(state.waiting).toEqual([]);
    handle.release();
    expect(readHostTestQueueState(env)).toMatchObject({ holders: [], waiting: [] });
  });

  test('two affected runs with N=2 hold slots at the same time and a third waits until one releases', async () => {
    const env = queueEnv(2);
    const first = await enter(env, 'affected', 'first');
    const second = await enter(env, 'affected', 'second');
    const state = readHostTestQueueState(env);
    expect(state.slots).toBe(2);
    expect(state.holders.map((entry) => entry.command[0])).toEqual(['first', 'second']);
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: first.token })).toBe(true);
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: second.token })).toBe(true);

    let thirdGranted = false;
    const third = enter(env, 'affected', 'third').then((handle) => { thirdGranted = true; return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 1 || null);
    await Bun.sleep(50);
    expect(thirdGranted).toBe(false);

    first.release();
    const thirdHandle = await third;
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: first.token })).toBe(false);
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: second.token })).toBe(true);
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: thirdHandle.token })).toBe(true);
    expect(readHostTestQueueState(env).holders.map((entry) => entry.command[0])).toEqual(['second', 'third']);
    second.release();
    thirdHandle.release();
    expect(readHostTestQueueState(env)).toMatchObject({ holders: [], waiting: [] });
  });

  test('full and release wait until all affected runs end, and a new affected run waits behind them', async () => {
    const env = queueEnv(2);
    const a1 = await enter(env, 'affected', 'a1');
    const a2 = await enter(env, 'affected', 'a2');
    const order: string[] = [];

    const full = enter(env, 'full', 'full').then((handle) => { order.push('full'); return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 1 || null);
    const a3 = enter(env, 'affected', 'a3').then((handle) => { order.push('a3'); return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 2 || null);
    expect(readHostTestQueueState(env).waiting.map((entry) => entry.command[0])).toEqual(['full', 'a3']);

    // Freeing one slot while a2 still runs admits neither full nor the affected run behind it.
    a1.release();
    await Bun.sleep(50);
    expect(order).toEqual([]);
    expect(readHostTestQueueState(env).holders.map((entry) => entry.command[0])).toEqual(['a2']);

    a2.release();
    const fullHandle = await full;
    await Bun.sleep(50);
    expect(order).toEqual(['full']);
    expect(readHostTestQueueState(env).holders.map((entry) => entry.command[0])).toEqual(['full']);

    fullHandle.release();
    const a3Handle = await a3;
    expect(order).toEqual(['full', 'a3']);

    // A release run also drains active affected runs and blocks a later affected run.
    const release = enter(env, 'release', 'release').then((handle) => { order.push('release'); return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 1 || null);
    const a4 = enter(env, 'affected', 'a4').then((handle) => { order.push('a4'); return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 2 || null);
    await Bun.sleep(50);
    expect(order).toEqual(['full', 'a3']);

    a3Handle.release();
    const releaseHandle = await release;
    await Bun.sleep(50);
    expect(order).toEqual(['full', 'a3', 'release']);
    releaseHandle.release();
    (await a4).release();
    expect(order).toEqual(['full', 'a3', 'release', 'a4']);
  });

  test('every run waits for the holder, and a release check runs before an earlier affected run', async () => {
    const env = queueEnv();
    const full = await enter(env, 'full', 'full');
    const order: string[] = [];
    const affected = enter(env, 'affected', 'affected').then((handle) => { order.push('affected'); return handle; });
    await until(() => readHostTestQueueState(env).waiting.length === 1 || null);
    const release = enter(env, 'release', 'release').then((handle) => { order.push('release'); return handle; });
    const waiting = await until(() => {
      const state = readHostTestQueueState(env);
      return state.waiting.length === 2 ? state.waiting : null;
    });
    expect(waiting.map((entry) => entry.command[0])).toEqual(['release', 'affected']);
    await Bun.sleep(50);
    expect(order).toEqual([]);

    full.release();
    const releaseHandle = await release;
    await Bun.sleep(50);
    expect(order).toEqual(['release']);
    releaseHandle.release();
    (await affected).release();
    expect(order).toEqual(['release', 'affected']);
  });

  test('only the live lock owner run id skips the queue', async () => {
    const env = queueEnv();
    const handle = await enter(env, 'affected', 'holder');
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: handle.token })).toBe(true);
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: 'foreign' })).toBe(false);
    handle.release();
    expect(isHostTestQueueHolder({ ...env, [HOST_TEST_QUEUE_HOLDER_ENV]: handle.token })).toBe(false);
  });

  test('a killed wrapper keeps the lock while its command group runs, and the next run gets it after the group ends', async () => {
    const env = queueEnv();
    const holderEnv = { ...process.env, ...env };
    delete holderEnv[HOST_TEST_QUEUE_HOLDER_ENV];
    delete holderEnv[HOST_TEST_QUEUE_SLOTS_ENV];
    const wrapper = spawn('bun', ['scripts/host-test-queue.ts', 'run', '--kind', 'full', '--', 'sleep', '30'], { cwd: ROOT, env: holderEnv, stdio: 'ignore' });
    const pgid = await until(() => readHostTestQueueState(env).holders[0]?.pgid);
    wrapper.kill('SIGKILL');
    await until(() => (wrapper.exitCode !== null || wrapper.signalCode !== null) || null);
    expect(readHostTestQueueState(env).holders[0]?.liveness).toBe('live');

    let granted = false;
    const next = enter(env, 'affected', 'next').then((handle) => { granted = true; return handle; });
    await Bun.sleep(300);
    expect(granted).toBe(false);
    process.kill(-pgid, 'SIGKILL');

    const handle = await next;
    const state = readHostTestQueueState(env);
    expect(state.holders).toHaveLength(1);
    expect(state.holders[0]?.pid).toBe(process.pid);
    expect(state.holders[0]?.command).toEqual(['next']);
    expect(state.waiting).toEqual([]);
    handle.release();
  });

  test('a dead affected holder slot is freed while another affected holder keeps its slot', async () => {
    const env = queueEnv(2);
    const live = await enter(env, 'affected', 'live');
    const holderEnv = { ...process.env, ...env };
    delete holderEnv[HOST_TEST_QUEUE_HOLDER_ENV];
    const wrapper = spawn('bun', ['scripts/host-test-queue.ts', 'run', '--kind', 'affected', '--', 'sleep', '30'], { cwd: ROOT, env: holderEnv, stdio: 'ignore' });
    let pgid: number | undefined;
    try {
      pgid = await until(() => readHostTestQueueState(env).holders.find((entry) => entry.pid !== process.pid)?.pgid);
      const reclaimed: string[] = [];
      let nextGranted = false;
      const next = enter(env, 'affected', 'next', (path) => reclaimed.push(path)).then((handle) => { nextGranted = true; return handle; });
      await until(() => readHostTestQueueState(env).waiting.length === 1 || null);

      wrapper.kill('SIGKILL');
      await until(() => (wrapper.exitCode !== null || wrapper.signalCode !== null) || null);
      await Bun.sleep(150);
      expect(nextGranted).toBe(false);

      process.kill(-pgid, 'SIGKILL');
      pgid = undefined;
      const nextHandle = await next;
      expect(reclaimed).toHaveLength(1);
      expect(readHostTestQueueState(env).holders.map((entry) => entry.command[0])).toEqual(['live', 'next']);
      nextHandle.release();
    } finally {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
      if (pgid !== undefined) try { process.kill(-pgid, 'SIGKILL'); } catch {}
      live.release();
    }
  });

  test('an empty lock directory left by a killed publisher is freed', async () => {
    const env = queueEnv();
    const lock = join(env.REPO_HARNESS_HOME!, 'host-test-queue', 'holder.lock');
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const handle = await enter(env, 'affected', 'after-empty');
    expect(readHostTestQueueState(env).holders[0]?.command).toEqual(['after-empty']);
    handle.release();
  });

  // Windows gives EPERM, not ENOENT, on a ticket that another member just
  // unlinked (#2609), until the delete ends (#2615).
  test.each([
    ['a ticket that the other member unlinked is skipped', 'unlinked'],
    ['a ticket that is still there after the EPERM clears is read', 'cleared'],
    ['a ticket that keeps an EPERM past the bound is a real access refusal', 'refused'],
  ] as const)('windows EPERM on the ticket read: %s', (_name, race) => {
    const env = queueEnv();
    const directory = join(env.REPO_HARNESS_HOME!, 'host-test-queue', 'tickets');
    mkdirSync(directory, { recursive: true });
    const ticket = join(directory, '1-000000000000000-other.json');
    writeFileSync(ticket, JSON.stringify({
      token: 'other', pid: process.pid, start_time: 'start', kind: 'affected', cwd: ROOT, command: ['other'],
      enqueued_at: new Date(0).toISOString(), acquired_at: null, lock_token: null, pgid: null,
    }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const fail = () => {
      if (race === 'unlinked') rmSync(ticket);
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${ticket}'`), { code: 'EPERM', syscall: 'open' });
    };
    const read = race === 'refused' ? spyOn(fs, 'readFileSync').mockImplementation(fail) : spyOn(fs, 'readFileSync').mockImplementationOnce(fail);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      if (race === 'refused') expect(() => readHostTestQueueState(env)).toThrow('EPERM');
      else expect(readHostTestQueueState(env).waiting.map(entry => entry.token)).toEqual(race === 'cleared' ? ['other'] : []);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      read.mockRestore();
    }
  });

  test('Linux /proc scan releases zombie-only groups, keeps mixed live+zombie groups, and fails closed on unreadable /proc', () => {
    const statRow = (pid: number, comm: string, state: string, pgrp: number, ticks: string) =>
      `${pid} (${comm}) ${state} 1 ${pgrp} 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0`;
    const env = queueEnv();
    const directory = join(env.REPO_HARNESS_HOME!, 'host-test-queue', 'tickets');
    mkdirSync(directory, { recursive: true });
    const wrapperPid = 5100;
    const pgid = 5200;
    writeFileSync(join(directory, '0-zombie.json'), JSON.stringify({
      token: 'zombie-holder', pid: wrapperPid, start_time: 'linux:boot:100', kind: 'affected', cwd: ROOT,
      command: ['bun', 'test'], enqueued_at: new Date().toISOString(), acquired_at: new Date().toISOString(),
      lock_token: 'zombie-lock', pgid,
    }));

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const originalKill = process.kill;
    const realReaddir = fs.readdirSync.bind(fs);
    const realReadFile = fs.readFileSync.bind(fs);
    let procEntries: string[] | Error = ['self', 'cpuinfo', '5100', '5200', '5201', '5202', '9999'];
    let procTasks = new Map<string, string[] | Error>();
    let procStats = new Map<string, string | NodeJS.ErrnoException>();
    let groupAlive = true;

    const readdirSpy = spyOn(fs, 'readdirSync').mockImplementation(((target: Parameters<typeof fs.readdirSync>[0], options?: Parameters<typeof fs.readdirSync>[1]) => {
      const key = String(target);
      if (key === '/proc') {
        if (procEntries instanceof Error) throw procEntries;
        return procEntries as unknown as ReturnType<typeof fs.readdirSync>;
      }
      if (key.startsWith('/proc/')) {
        const entry = procTasks.get(key);
        if (entry === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        if (entry instanceof Error) throw entry;
        return entry as unknown as ReturnType<typeof fs.readdirSync>;
      }
      return realReaddir(target, options as never);
    }) as typeof fs.readdirSync);
    const readFileSpy = spyOn(fs, 'readFileSync').mockImplementation(((target: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) => {
      const key = String(target);
      if (key.startsWith('/proc/')) {
        const entry = procStats.get(key);
        if (entry === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        if (entry instanceof Error) throw entry;
        return entry as unknown as ReturnType<typeof fs.readFileSync>;
      }
      return realReadFile(target, options as never);
    }) as typeof fs.readFileSync);
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    process.kill = ((target: number) => {
      if (target === -pgid && !groupAlive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return true;
    }) as unknown as typeof process.kill;

    try {
      // Zombie wrapper + zombie/dead group members (with spaces/parens in comm) + transient ENOENT/ESRCH on unrelated PID -> dead.
      procTasks = new Map<string, string[] | Error>([
        ['/proc/5100/task', ['5100']],
        ['/proc/5200/task', ['5200']],
        ['/proc/5201/task', ['5201']],
      ]);
      procStats = new Map<string, string | NodeJS.ErrnoException>([
        ['/proc/5100/stat', statRow(5100, 'bun (wrapper)', 'Z', 5100, '100')],
        ['/proc/5100/task/5100/stat', statRow(5100, 'bun (wrapper)', 'Z', 5100, '100')],
        ['/proc/5200/stat', statRow(5200, 'bun (test worker) 1', 'Z', pgid, '200')],
        ['/proc/5200/task/5200/stat', statRow(5200, 'bun (test worker) 1', 'Z', pgid, '200')],
        ['/proc/5201/stat', statRow(5201, 'sh (child)', 'X', pgid, '201')],
        ['/proc/5201/task/5201/stat', statRow(5201, 'sh (child)', 'X', pgid, '201')],
        ['/proc/5202/stat', Object.assign(new Error('ESRCH'), { code: 'ESRCH' })],
        ['/proc/9999/stat', statRow(9999, 'other', 'S', 9999, '999')],
      ]);
      expect(testGroupHasLiveMembers(pgid)).toBe(false);
      expect(readHostTestQueueState(env).holders[0]?.liveness).toBe('dead');

      // Zombie thread-group leader (pthread_exit) with a live sibling thread stays live.
      procTasks.set('/proc/5200/task', ['5200', '5209']);
      procStats.set('/proc/5200/task/5209/stat', statRow(5209, 'worker-thread', 'S', pgid, '202'));
      expect(testGroupHasLiveMembers(pgid)).toBe(true);
      expect(readHostTestQueueState(env).holders[0]?.liveness).toBe('live');

      // Unreadable /proc/<pid>/task fails closed.
      procTasks.set('/proc/5200/task', Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      expect(testGroupHasLiveMembers(pgid)).toBe(true);
      procTasks.set('/proc/5200/task', ['5200']);

      // Mixed live + zombie group stays live.
      procStats.set('/proc/5201/stat', statRow(5201, 'bun (live) 2', 'S', pgid, '201'));
      expect(testGroupHasLiveMembers(pgid)).toBe(true);
      expect(readHostTestQueueState(env).holders[0]?.liveness).toBe('live');

      // Malformed /proc/<pid>/stat fails closed.
      procStats.set('/proc/5201/stat', statRow(5201, 'sh', 'Z', pgid, '201'));
      procStats.set('/proc/9999/stat', '9999 broken');
      expect(testGroupHasLiveMembers(pgid)).toBe(true);

      // Non-transient /proc/<pid>/stat read error fails closed.
      procStats.set('/proc/9999/stat', Object.assign(new Error('EIO'), { code: 'EIO' }));
      expect(testGroupHasLiveMembers(pgid)).toBe(true);

      // Visible-none while process group still exists fails closed.
      procStats = new Map([['/proc/9999/stat', statRow(9999, 'other', 'S', 9999, '999')]]);
      expect(testGroupHasLiveMembers(pgid)).toBe(true);

      // Unreadable /proc fails closed.
      procEntries = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      expect(testGroupHasLiveMembers(pgid)).toBe(true);

      // Absent process group short-circuits to false without scanning /proc.
      groupAlive = false;
      expect(testGroupHasLiveMembers(pgid)).toBe(false);
    } finally {
      process.kill = originalKill;
      Object.defineProperty(process, 'platform', platform);
      readdirSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });
});
