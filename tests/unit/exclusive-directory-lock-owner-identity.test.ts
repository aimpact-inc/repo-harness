import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  acquireExclusiveDirectoryLock,
  exclusiveDirectoryLockOwnerLiveness,
  ExclusiveLockContentionError,
  type ExclusiveDirectoryLockOwner,
  readExclusiveDirectoryLockOwner,
} from '../../src/effects/locking/exclusive-directory-lock';
import { currentProcessStartTime, parseLinuxProcStat, readProcessStartTime } from '../../src/effects/locking/process-start-time';

const LOCK = 'locks/owner.lock';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-lock-owner-identity-')));
  roots.push(root);
  return root;
}

function forgeOwner(root: string, record: Record<string, unknown> & { readonly pid: number }): string {
  const lockPath = join(root, LOCK);
  const token = `${record.pid}-${Date.now()}-00000000-0000-4000-8000-000000000915`;
  const ownerPath = join(lockPath, `${token}.json`);
  mkdirSync(lockPath, { recursive: true, mode: 0o700 });
  writeFileSync(ownerPath, `${JSON.stringify({ ...record, created_at: Date.now() - 60_000, token })}\n`, { mode: 0o600 });
  return ownerPath;
}

function acquireOnce(root: string, reclaimed: string[]): void {
  acquireExclusiveDirectoryLock(root, LOCK, { waitTimeoutMs: 1, onStaleReclaim: path => reclaimed.push(path) }).release();
}

describe('exclusive directory lock owner identity', () => {
  test('the published owner record carries the OS start time of the owner process', () => {
    const root = temporaryRoot();
    const lock = acquireExclusiveDirectoryLock(root, LOCK);
    try {
      const [entry] = readdirSync(lock.lockPath);
      const record = JSON.parse(readFileSync(join(lock.lockPath, entry!), 'utf-8')) as Record<string, unknown>;
      expect(record.pid).toBe(process.pid);
      expect(record.start_time).toBe(currentProcessStartTime());
      expect(readExclusiveDirectoryLockOwner(root, LOCK)).toEqual({
        lockPath: lock.lockPath, pid: process.pid, startTime: currentProcessStartTime(), token: lock.ownerToken,
      });
    } finally {
      lock.release();
    }
  });

  test('a live PID with a different start time is a reused PID and its lock is stale', () => {
    const root = temporaryRoot();
    const ownerPath = forgeOwner(root, { pid: process.pid, start_time: `${currentProcessStartTime()}-earlier-process` });
    const owner = readExclusiveDirectoryLockOwner(root, LOCK);
    expect(owner).not.toBeNull();
    expect(exclusiveDirectoryLockOwnerLiveness(owner!)).toBe('dead');

    const reclaimed: string[] = [];
    acquireOnce(root, reclaimed);
    expect(reclaimed).toEqual([join(root, LOCK)]);
    expect(existsSync(ownerPath)).toBe(false);
    expect(existsSync(join(root, LOCK))).toBe(false);
  });

  test('another live process keeps its lock only while its start time matches the record', async () => {
    const root = temporaryRoot();
    // The child blocks on stdin, so it stays alive until the test closes the pipe.
    const child = spawn(process.execPath, ['-e', 'await Bun.stdin.text()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    try {
      const startTime = readProcessStartTime(child.pid!);
      expect(startTime).not.toBeNull();

      const liveOwner = forgeOwner(root, { pid: child.pid!, start_time: startTime });
      expect(() => acquireExclusiveDirectoryLock(root, LOCK, { waitTimeoutMs: 1 })).toThrow(ExclusiveLockContentionError);
      expect(existsSync(liveOwner)).toBe(true);
      rmSync(join(root, LOCK), { recursive: true, force: true });

      forgeOwner(root, { pid: child.pid!, start_time: `${startTime}-earlier-process` });
      const reclaimed: string[] = [];
      acquireOnce(root, reclaimed);
      expect(reclaimed).toEqual([join(root, LOCK)]);
    } finally {
      child.stdin!.end();
      await exited;
    }
  });

  test('an owner record without a start time is never proven stale, even with a dead PID', () => {
    const root = temporaryRoot();
    const exited = spawnSync(process.execPath, ['-e', '']);
    expect(exited.status).toBe(0);
    const ownerPath = forgeOwner(root, { pid: exited.pid });
    const owner = readExclusiveDirectoryLockOwner(root, LOCK);
    expect(owner).toEqual({
      lockPath: join(root, LOCK), pid: exited.pid, startTime: null, token: expect.any(String),
    });
    expect(exclusiveDirectoryLockOwnerLiveness(owner!)).toBe('dead');

    expect(() => acquireExclusiveDirectoryLock(root, LOCK, { waitTimeoutMs: 1 })).toThrow(ExclusiveLockContentionError);
    expect(existsSync(ownerPath)).toBe(true);
  });

  test('#973: a pre-#934 owner record { pid, created_at, token } still identifies its owner', () => {
    const root = temporaryRoot();
    const ownerPath = forgeOwner(root, { pid: process.pid });
    const token = ownerPath.slice(join(root, LOCK).length + 1, -'.json'.length);
    expect(Object.keys(JSON.parse(readFileSync(ownerPath, 'utf-8'))).sort()).toEqual(['created_at', 'pid', 'token']);
    const owner = readExclusiveDirectoryLockOwner(root, LOCK);
    expect(owner).toEqual({ lockPath: join(root, LOCK), pid: process.pid, startTime: null, token });
    expect(exclusiveDirectoryLockOwnerLiveness(owner!)).toBe('unverified');

    expect(() => acquireExclusiveDirectoryLock(root, LOCK, { waitTimeoutMs: 1 })).toThrow(ExclusiveLockContentionError);
    expect(existsSync(ownerPath)).toBe(true);
  });

  test('an owner record whose pid or token does not match its file name has no owner', () => {
    const root = temporaryRoot();
    const ownerPath = forgeOwner(root, { pid: process.pid });
    const record = JSON.parse(readFileSync(ownerPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(ownerPath, `${JSON.stringify({ ...record, pid: process.pid + 1 })}\n`);
    expect(readExclusiveDirectoryLockOwner(root, LOCK)).toBeNull();
    writeFileSync(ownerPath, `${JSON.stringify({ ...record, token: `${record.token}-forged` })}\n`);
    expect(readExclusiveDirectoryLockOwner(root, LOCK)).toBeNull();
  });

  test('stale-owner callback errors reach acquisition at both proof checks and preserve the owner', () => {
    for (const failAt of [1, 2]) {
      const root = temporaryRoot();
      const ownerPath = forgeOwner(root, { pid: process.pid, start_time: `${currentProcessStartTime()}-earlier-process` });
      const before = readFileSync(ownerPath, 'utf-8');
      const failure = Object.assign(new Error('stale-owner probe failed'), { code: 'EIO' });
      let calls = 0;
      expect(() => acquireExclusiveDirectoryLock(root, LOCK, {
        waitTimeoutMs: 1,
        canReclaimStaleOwner: () => { if (++calls === failAt) throw failure; return true; },
      })).toThrow(failure);
      expect(calls).toBe(failAt);
      expect(readFileSync(ownerPath, 'utf-8')).toBe(before);
    }
  });

  test('owner liveness distinguishes absent, inaccessible and failed probes', () => {
    const kill = process.kill;
    const owner = { lockPath: '', pid: process.pid, startTime: null, token: '' };
    try {
      for (const [code, result] of [['ESRCH', 'dead'], ['EPERM', 'unverified'], ['EIO', null]] as const) {
        const failure = Object.assign(new Error(code), { code });
        process.kill = () => { throw failure; };
        if (result === null) {
          expect(() => exclusiveDirectoryLockOwnerLiveness(owner)).toThrow(failure);
          const root = temporaryRoot();
          const ownerPath = forgeOwner(root, { pid: owner.pid, start_time: 'recorded-start-time' });
          expect(() => acquireExclusiveDirectoryLock(root, LOCK, { waitTimeoutMs: 1 })).toThrow(failure);
          expect(existsSync(ownerPath)).toBe(true);
        } else expect(exclusiveDirectoryLockOwnerLiveness(owner)).toBe(result);
      }
    } finally { process.kill = kill; }
  });

  test('the process table reports a stable start time for a live PID and none for an exited one', () => {
    expect(readProcessStartTime(process.pid)).toBe(currentProcessStartTime());
    expect(readProcessStartTime(process.pid)).toBe(currentProcessStartTime());
    const exited = spawnSync(process.execPath, ['-e', '']);
    expect(exited.status).toBe(0);
    expect(readProcessStartTime(exited.pid)).toBeNull();
  });

  test.skipIf(process.platform !== 'darwin')('Darwin treats a lock with a different start time for PID 1 as stale', () => {
    const startTime = readProcessStartTime(1);
    expect(startTime).toMatch(/^darwin:/);

    const root = temporaryRoot();
    forgeOwner(root, { pid: 1, start_time: `${startTime}-earlier-process` });
    const owner = readExclusiveDirectoryLockOwner(root, LOCK);
    expect(owner).not.toBeNull();
    expect(exclusiveDirectoryLockOwnerLiveness(owner!)).toBe('dead');
  });

  test.skipIf(process.platform !== 'darwin')('a PID outside the Darwin pid_t range cannot alias a live PID', () => {
    expect(readProcessStartTime(2 ** 32 + process.pid)).toBeNull();
  });

  test.skipIf(process.platform !== 'darwin')('an unreaped Darwin child has no start time', async () => {
    // Wait for SIGCHLD without reaping, then hold the zombie until stdin closes.
    const parent = Bun.spawn(['/usr/bin/perl', '-e', `
      my $exited = 0;
      $SIG{CHLD} = sub { $exited = 1 };
      my $pid = fork();
      die "fork: $!" unless defined $pid;
      exit 0 if $pid == 0;
      select undef, undef, undef, 0.01 until $exited;
      print "$pid\\n";
      close STDOUT;
      <STDIN>;
      waitpid($pid, 0);
    `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    try {
      const pid = Number(await new Response(parent.stdout).text());
      expect(pid).toBeGreaterThan(1);
      expect(process.kill(pid, 0)).toBe(true);
      expect(readProcessStartTime(pid)).toBeNull();
    } finally {
      parent.stdin.end();
      await parent.exited;
    }
  });

  test('a killed child that the parent still holds has no start time', async () => {
    const child = spawn(process.execPath, ['-e', 'await Bun.stdin.text()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    expect(readProcessStartTime(child.pid!)).not.toBeNull();
    child.kill('SIGKILL');
    await exited;
    expect(readProcessStartTime(child.pid!)).toBeNull();
  });

  test('Linux /proc stat parser handles spaces and parentheses in comm and treats zombie/dead wrapper PIDs as dead', () => {
    const statRow = (pid: number, comm: string, state: string, pgrp: number, ticks: string) =>
      `${pid} (${comm}) ${state} 1 ${pgrp} 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0`;
    expect(parseLinuxProcStat(statRow(4201, 'bun (worker) 1', 'S', 4200, '424242'))).toEqual({
      state: 'S', pgrp: 4200, startTicks: '424242',
    });
    expect(parseLinuxProcStat('4201 malformed-without-paren S 1 4200')).toBeNull();

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const kill = process.kill;
    const realReaddir = fs.readdirSync.bind(fs);
    const tasks = new Map<string, string[] | Error>([
      ['/proc/4202/task', ['4202']],
      ['/proc/4203/task', ['4203']],
      ['/proc/4206/task', ['4206', '4209']],
      ['/proc/4207/task', Object.assign(new Error('EACCES'), { code: 'EACCES' })],
    ]);
    const stats = new Map<string, string | NodeJS.ErrnoException>([
      ['/proc/sys/kernel/random/boot_id', '11111111-2222-3333-4444-555555555555\n'],
      ['/proc/4201/stat', statRow(4201, 'bun (worker) 1', 'S', 4200, '424242')],
      ['/proc/4202/stat', statRow(4202, 'bun (zombie)', 'Z', 4200, '424243')],
      ['/proc/4202/task/4202/stat', statRow(4202, 'bun (zombie)', 'Z', 4200, '424243')],
      ['/proc/4203/stat', statRow(4203, 'bun (dead)', 'X', 4200, '424244')],
      ['/proc/4203/task/4203/stat', statRow(4203, 'bun (dead)', 'X', 4200, '424244')],
      ['/proc/4204/stat', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })],
      ['/proc/4205/stat', '4205 (broken) S 1'],
      ['/proc/4206/stat', statRow(4206, 'bun (pthread)', 'Z', 4200, '424246')],
      ['/proc/4206/task/4206/stat', statRow(4206, 'bun (pthread)', 'Z', 4200, '424246')],
      ['/proc/4206/task/4209/stat', statRow(4209, 'worker-thread', 'S', 4200, '424247')],
      ['/proc/4207/stat', statRow(4207, 'bun (unreadable)', 'Z', 4200, '424248')],
    ]);
    const readdirSpy = spyOn(fs, 'readdirSync').mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], options?: Parameters<typeof fs.readdirSync>[1]) => {
      const key = String(path);
      if (key.startsWith('/proc/')) {
        const entry = tasks.get(key);
        if (entry === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        if (entry instanceof Error) throw entry;
        return entry as unknown as ReturnType<typeof fs.readdirSync>;
      }
      return realReaddir(path, options as never);
    }) as typeof fs.readdirSync);
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((path: Parameters<typeof fs.readFileSync>[0]) => {
      const entry = stats.get(String(path));
      if (entry === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      if (entry instanceof Error) throw entry;
      return entry as unknown as ReturnType<typeof fs.readFileSync>;
    }) as typeof fs.readFileSync);
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    process.kill = (() => true) as unknown as typeof process.kill;
    try {
      const liveStart = readProcessStartTime(4201);
      expect(liveStart).toMatch(/^linux:[0-9a-f-]{36}:424242$/i);
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4201, startTime: liveStart, token: 'live' })).toBe('live');
      expect(readProcessStartTime(4202)).toBeNull();
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4202, startTime: 'linux:boot:424243', token: 'zombie' })).toBe('dead');
      expect(readProcessStartTime(4203)).toBeNull();
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4203, startTime: 'linux:boot:424244', token: 'dead' })).toBe('dead');
      expect(readProcessStartTime(4204)).toBeNull();
      expect(() => readProcessStartTime(4205)).toThrow('malformed /proc stat');
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4205, startTime: 'linux:boot:1', token: 'bad' })).toBe('unverified');
      const pthreadStart = readProcessStartTime(4206);
      expect(pthreadStart).toMatch(/^linux:[0-9a-f-]{36}:424246$/i);
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4206, startTime: pthreadStart, token: 'pthread' })).toBe('live');
      expect(() => readProcessStartTime(4207)).toThrow('cannot inspect /proc task states');
      expect(exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: 4207, startTime: 'linux:boot:424248', token: 'unreadable' })).toBe('unverified');
    } finally {
      process.kill = kill;
      Object.defineProperty(process, 'platform', platform);
      readdirSpy.mockRestore();
      readSpy.mockRestore();
    }
  });
});


test('reading the owner during real concurrent releases returns an owner or null without an ENOENT failure', async () => {
  const root = temporaryRoot();
  const module = join(import.meta.dir, '../../src/effects/locking/exclusive-directory-lock.ts');
  const code = `import { acquireExclusiveDirectoryLock } from ${JSON.stringify(module)};
    for (let i = 0; i < 200; i++) { const lock = acquireExclusiveDirectoryLock(process.argv[1], 'agent.lock'); lock.release(); }`;
  const child = Bun.spawn([process.execPath, '-e', code, root], { stdout: 'ignore', stderr: 'pipe' });
  const failures: string[] = [];
  try {
    for (let i = 0; i < 20_000; i++) {
      try { readExclusiveDirectoryLockOwner(root, 'agent.lock'); }
      catch (error) { failures.push(String(error)); }
    }
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe('');
    expect(failures).toEqual([]);
    expect(readExclusiveDirectoryLockOwner(root, 'agent.lock')).toBeNull();
    // The race handling must not hide unsafe-path errors.
    symlinkSync(root, join(root, 'agent.lock'));
    expect(() => readExclusiveDirectoryLockOwner(root, 'agent.lock')).toThrow('unsafe lock path');
  } finally { child.kill(); await child.exited; }
}, 60_000);

// Windows gives EPERM, not ENOENT, on a directory that a concurrent release left
// delete-pending (#2588), until the delete ends (#2615). The injected readdir
// runs the release race, then fails once, or on every attempt for a refusal.
function readOwnerWithWindowsEperm(race: (lockPath: string) => void, refused = false): ExclusiveDirectoryLockOwner | null {
  const root = temporaryRoot();
  const lockPath = join(root, LOCK);
  forgeOwner(root, { pid: process.pid });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const fail = () => {
    race(lockPath);
    throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${lockPath}'`), { code: 'EPERM', syscall: 'scandir' });
  };
  const readdir = refused ? spyOn(fs, 'readdirSync').mockImplementation(fail) : spyOn(fs, 'readdirSync').mockImplementationOnce(fail);
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try { return readExclusiveDirectoryLockOwner(root, LOCK); } finally {
    Object.defineProperty(process, 'platform', platform);
    readdir.mockRestore();
  }
}

describe('windows EPERM on the owner read during a release', () => {
  test('a removed lock directory is no observed owner', () => {
    expect(readOwnerWithWindowsEperm(lockPath => rmSync(lockPath, { recursive: true }))).toBeNull();
  });

  test('a lock directory that the next acquirer created is no observed owner', () => {
    // Keep the old directory alive so the new one cannot reuse its inode.
    expect(readOwnerWithWindowsEperm(lockPath => {
      renameSync(lockPath, `${lockPath}.released`);
      mkdirSync(lockPath);
    })).toBeNull();
  });

  test('the same lock directory whose EPERM clears reads its owner', () => {
    expect(readOwnerWithWindowsEperm(() => {})?.pid).toBe(process.pid);
  });

  test('the same lock directory keeps an EPERM past the bound as a real access refusal', () => {
    expect(() => readOwnerWithWindowsEperm(() => {}, true)).toThrow('EPERM');
  });
});
