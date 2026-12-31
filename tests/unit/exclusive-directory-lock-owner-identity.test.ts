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
  withExclusiveDirectoryLock,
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

const LOCK_MODULE = join(import.meta.dir, '../../src/effects/locking/exclusive-directory-lock.ts');
const CRASH_WORKER = join(import.meta.dir, '../fixtures/exclusive-lock-owner-crash-worker.ts');

describe('exclusive directory lock crash and contention', () => {
  test('a live lock waits for its owner to release instead of being reclaimed', async () => {
    const root = temporaryRoot();
    const lockPath = join(root, LOCK);
    const ownerPath = forgeOwner(root, { pid: process.pid, start_time: currentProcessStartTime() });
    const releaser = Bun.spawn([process.execPath, '-e', `
      import { rmdirSync, unlinkSync } from 'fs';
      await Bun.sleep(150);
      unlinkSync(process.argv[1]);
      rmdirSync(process.argv[2]);
    `, ownerPath, lockPath], { stdout: 'ignore', stderr: 'pipe' });
    try {
      const started = performance.now();
      const reclaimed: string[] = [];
      const ran = withExclusiveDirectoryLock(root, LOCK, () => 'acquired', {
        waitTimeoutMs: 5_000,
        onStaleReclaim: (path) => reclaimed.push(path),
      });
      const elapsedMs = performance.now() - started;
      expect(ran).toBe('acquired');
      expect(reclaimed).toEqual([]);
      expect(elapsedMs).toBeGreaterThanOrEqual(80);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(existsSync(lockPath)).toBe(false);
      expect(await releaser.exited).toBe(0);
    } finally {
      releaser.kill();
      await releaser.exited;
    }
  }, 10_000);

  test.skipIf(process.platform === 'win32')('an owner killed while it writes its record leaves no unreadable owner and no wedged lock', () => {
    const root = temporaryRoot();
    const relativeLockPath = 'locks/owner-crash.lock';
    const lockPath = join(root, relativeLockPath);
    const child = spawnSync(process.execPath, [CRASH_WORKER, root, relativeLockPath], {
      encoding: 'utf-8',
      timeout: 10_000,
    });
    expect(child.signal, child.stderr).toBe('SIGKILL');
    const owners = existsSync(lockPath) ? readdirSync(lockPath) : [];
    expect(owners.length).toBeLessThanOrEqual(1);
    for (const owner of owners) {
      const bytes = readFileSync(join(lockPath, owner), 'utf-8');
      expect(() => JSON.parse(bytes), `${owner} holds ${JSON.stringify(bytes)}`).not.toThrow();
    }
    const handle = acquireExclusiveDirectoryLock(root, relativeLockPath);
    handle.release();
    expect(existsSync(lockPath)).toBe(false);
  }, 20_000);

  test('a lock whose name is about 200 bytes long can be acquired and released', () => {
    const root = temporaryRoot();
    const relativeLockPath = `locks/${'l'.repeat(195)}.lock`;
    const handle = acquireExclusiveDirectoryLock(root, relativeLockPath);
    handle.release();
    expect(existsSync(join(root, relativeLockPath))).toBe(false);
  });

  test('a contender waiting on a held lock holds no staged owner record during the wait', async () => {
    const root = temporaryRoot();
    const relativeLockPath = 'locks/held.lock';
    const parent = join(root, 'locks');
    const holder = acquireExclusiveDirectoryLock(root, relativeLockPath);
    try {
      const contender = Bun.spawn([process.execPath, '-e', `
        const lock = await import(process.env.LOCK_MODULE);
        try {
          lock.acquireExclusiveDirectoryLock(process.env.LOCK_ROOT, process.env.LOCK_RELATIVE, { waitTimeoutMs: 1500 });
        } catch (error) {
          if (error instanceof lock.ExclusiveLockContentionError) {
            process.stdout.write(error.kind);
            process.exit(error.kind === 'timeout' ? 0 : 5);
          }
          process.stderr.write(String(error && error.stack || error));
          process.exit(6);
        }
        process.exit(4);
      `], {
        env: { ...process.env, LOCK_MODULE, LOCK_ROOT: root, LOCK_RELATIVE: relativeLockPath },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      let exited = false;
      const outcome = Promise.all([
        contender.exited,
        new Response(contender.stdout).text(),
        new Response(contender.stderr).text(),
      ]).finally(() => { exited = true; });
      const seen = new Set<string>();
      const recordStaged = () => {
        for (const entry of readdirSync(parent)) if (entry !== 'held.lock') seen.add(entry);
      };
      while (!exited) {
        recordStaged();
        await Bun.sleep(10);
      }
      recordStaged();
      const [exitCode, stdout, stderr] = await outcome;
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toBe('timeout');
      expect([...seen]).toEqual([]);
    } finally {
      holder.release();
    }
  }, 10_000);

  test('concurrent stale reclaimers preserve exclusive critical-section ownership', async () => {
    const root = temporaryRoot();
    const startPath = join(root, 'reclaim-start');
    const criticalDir = join(root, 'reclaim-critical');
    const workerCount = 12;
    const workerScript = `
      import { existsSync, unlinkSync, writeFileSync } from 'fs';
      import { join } from 'path';
      const lock = await import(process.env.LOCK_MODULE);
      while (!existsSync(process.env.START_PATH)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      lock.withExclusiveDirectoryLock(process.env.LOCK_ROOT, process.env.LOCK_RELATIVE, () => {
        const marker = join(process.env.CRITICAL_DIR, process.env.WORKER_ID);
        writeFileSync(marker, 'owned\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        unlinkSync(marker);
      });
    `;
    forgeOwner(root, { pid: 99999999, start_time: 'fixture-exited-owner' });
    mkdirSync(criticalDir, { recursive: true });
    let completed = 0;
    const workers = Array.from({ length: workerCount }, (_, index) => Bun.spawn([process.execPath, '-e', workerScript], {
      env: {
        ...process.env,
        LOCK_MODULE,
        LOCK_ROOT: root,
        LOCK_RELATIVE: LOCK,
        START_PATH: startPath,
        CRITICAL_DIR: criticalDir,
        WORKER_ID: `worker-${index}`,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }));
    const results = workers.map(async (worker) => {
      const [exitCode, stderr] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
      completed += 1;
      return { exitCode, stderr };
    });
    writeFileSync(startPath, 'go\n');
    let maxConcurrent = 0;
    while (completed < workerCount) {
      maxConcurrent = Math.max(maxConcurrent, readdirSync(criticalDir).length);
      await Bun.sleep(1);
    }
    const settled = await Promise.all(results);
    expect(settled.map((result) => result.exitCode), settled.map((result) => result.stderr).filter(Boolean).join('\n'))
      .toEqual(Array(workerCount).fill(0));
    expect(maxConcurrent).toBe(1);
    expect(existsSync(join(root, LOCK))).toBe(false);
  }, 20_000);

  test('a delayed live creator in the aged empty pre-token window cannot overlap a contender', async () => {
    const root = temporaryRoot();
    const lockDir = join(root, 'locks');
    const lockPath = join(root, LOCK);
    const readyPath = join(root, 'empty-owner-ready');
    const goPath = join(root, 'empty-owner-go');
    const finishedPath = join(root, 'empty-owner-finished');
    const criticalDir = join(root, 'empty-owner-critical');
    mkdirSync(lockDir, { recursive: true });
    mkdirSync(criticalDir, { recursive: true });
    const ownerScript = `
      import { closeSync, existsSync, mkdirSync, openSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'fs';
      import { join } from 'path';
      const token = \`\${process.pid}-0-00000000-0000-4000-8000-000000000004\`;
      const ownerPath = join(process.env.LOCK_PATH, \`\${token}.json\`);
      mkdirSync(process.env.LOCK_PATH, { mode: 0o700 });
      const old = new Date(Date.now() - 60_000);
      utimesSync(process.env.LOCK_PATH, old, old);
      writeFileSync(process.env.READY_PATH, 'ready\\n');
      const goDeadline = Date.now() + 10_000;
      while (!existsSync(process.env.GO_PATH)) {
        if (Date.now() > goDeadline) process.exit(1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      const fd = openSync(ownerPath, 'wx', 0o600);
      writeFileSync(fd, \`\${JSON.stringify({ pid: process.pid, created_at: Date.now(), token })}\\n\`);
      const marker = join(process.env.CRITICAL_DIR, 'empty-owner');
      writeFileSync(marker, 'owned\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      unlinkSync(marker);
      writeFileSync(process.env.FINISHED_PATH, 'finished\\n');
      closeSync(fd);
      try { unlinkSync(ownerPath); } catch {}
      try { rmdirSync(process.env.LOCK_PATH); } catch {}
    `;
    const owner = Bun.spawn([process.execPath, '-e', ownerScript], {
      env: { ...process.env, LOCK_PATH: lockPath, READY_PATH: readyPath, GO_PATH: goPath, FINISHED_PATH: finishedPath, CRITICAL_DIR: criticalDir },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    try {
      const readyDeadline = Date.now() + 5_000;
      while (!existsSync(readyPath) && Date.now() < readyDeadline) await Bun.sleep(5);
      expect(existsSync(readyPath)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      expect(readdirSync(criticalDir)).toEqual([]);
      writeFileSync(goPath, 'go\n');
      withExclusiveDirectoryLock(root, LOCK, () => {
        expect(existsSync(finishedPath)).toBe(true);
        expect(readdirSync(criticalDir)).toEqual([]);
      });
      const [ownerExit, ownerStderr] = await Promise.all([owner.exited, new Response(owner.stderr).text()]);
      expect(ownerExit, ownerStderr).toBe(0);
    } finally {
      owner.kill();
      await owner.exited;
    }
    expect(existsSync(lockPath)).toBe(false);
  }, 15_000);
});
