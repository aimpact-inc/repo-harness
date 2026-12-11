import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  cleanRoomEnvironment,
  finishCleanRoom,
  readSingletonHost,
  singletonHostShutDownCleanly,
  singletonHostStateScoped,
  stopSingletonHost,
} from '../scripts/lib/axr5-clean-room-runtime';

describe('AXR5 isolated runtime lifecycle', () => {
  test('overrides inherited state root and removes host database overrides without mutating the parent', () => {
    const inherited = {
      HOME: '/host',
      ARCHCONTEXT_STATE_DIR: '/host/state',
      ARCHCONTEXT_LOCAL_STORE_PATH: '/host/data.sqlite',
      ARCHCONTEXT_CODE_FACTS_STORE_PATH: '/host/code-facts.sqlite',
      PATH: '/tools',
    };
    const env = cleanRoomEnvironment('/fixture', inherited);
    expect(env.HOME).toBe(join('/fixture', 'host-home'));
    expect(env.ARCHCONTEXT_STATE_DIR).toBe(join('/fixture', 'runtime-state'));
    expect(env.ARCHCONTEXT_LOCAL_STORE_PATH).toBeUndefined();
    expect(env.ARCHCONTEXT_CODE_FACTS_STORE_PATH).toBeUndefined();
    expect(env.PATH).toBe('/tools');
    expect(inherited.ARCHCONTEXT_LOCAL_STORE_PATH).toBe('/host/data.sqlite');
    expect(inherited.ARCHCONTEXT_CODE_FACTS_STORE_PATH).toBe('/host/code-facts.sqlite');
    expect(inherited.ARCHCONTEXT_STATE_DIR).toBe('/host/state');
  });

  test('runs cleanup on failure and preserves both errors when cleanup throws', () => {
    let cleaned = false;
    const failure = new Error('projection failed');
    expect(() => {
      try { throw failure; } finally {
        finishCleanRoom({ failure: { error: failure }, cleanup: () => { cleaned = true; } });
      }
    }).toThrow('projection failed');
    expect(cleaned).toBe(true);

    const cleanupFailure = new Error('EBUSY');
    let caught: unknown;
    try {
      finishCleanRoom({ failure: { error: failure }, cleanup: () => { throw cleanupFailure; } });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([failure, cleanupFailure]);
  });

  test.skipIf(process.platform === 'win32')('stops a recorded archctx host and never signals a recorded pid that runs something else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'axr5-singleton-'));
    const entry = join(dir, 'bin', 'archctx.mjs');
    mkdirSync(dirname(entry));
    writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
    // A background job of an exited shell is not a child of this process, like the real daemon.
    const background = (command: string): number => {
      const launched = spawnSync('/bin/sh', ['-c', `${command} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' });
      const pid = Number(launched.stdout.trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      return pid;
    };
    const record = (pid: number) => writeFileSync(join(dir, 'daemon', 'archctxd.json'), JSON.stringify({ pid, startIdentity: 'ps:fixture', socketPath: join(dir, 'daemon', 'archctxd.sock'), token: 'secret' }));
    const archctxPid = background(`"${process.execPath}" "${entry}"`);
    const unrelatedPid = background(`"${process.execPath}" -e "setInterval(() => {}, 1000)"`);
    try {
      expect(() => stopSingletonHost(dir)).not.toThrow();
      mkdirSync(join(dir, 'daemon'));
      record(unrelatedPid);
      stopSingletonHost(dir, 5_000);
      expect(() => process.kill(unrelatedPid, 0)).not.toThrow();

      record(archctxPid);
      expect(readSingletonHost(dir)).toEqual({ pid: archctxPid, startIdentity: 'ps:fixture', socketPath: join(dir, 'daemon', 'archctxd.sock') });
      stopSingletonHost(dir, 5_000);
      expect(() => process.kill(archctxPid, 0)).toThrow();
    } finally {
      for (const pid of [archctxPid, unrelatedPid]) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('accepts daemon artifacts only in the state daemon directory and a clean shutdown only without store holds', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'axr5-scope-')));
    try {
      const stateDir = join(root, 'state');
      const home = join(root, 'home');
      const store = join(stateDir, 'repositories', 'repo.x', 'worktrees', 'ws.x', 'local-cache-v2.sqlite');
      mkdirSync(join(stateDir, 'daemon'), { recursive: true });
      mkdirSync(home);
      mkdirSync(dirname(store), { recursive: true });
      for (const name of ['archctxd.json', 'archctxd.lock', 'archctxd.log', 'archctxd.sock']) writeFileSync(join(stateDir, 'daemon', name), '');
      const host = { pid: 2 ** 22 + 7, startIdentity: 'ps:fixture', socketPath: join(stateDir, 'daemon', 'archctxd.sock') };
      expect(singletonHostStateScoped(stateDir, host, [home])).toBe(true);
      expect(singletonHostStateScoped(stateDir, { ...host, socketPath: join(home, 'archctxd.sock') }, [home])).toBe(false);
      writeFileSync(join(home, 'archctxd.sock'), '');
      expect(singletonHostStateScoped(stateDir, host, [home])).toBe(false);
      rmSync(join(home, 'archctxd.sock'));

      for (const name of ['archctxd.json', 'archctxd.lock', 'archctxd.sock']) rmSync(join(stateDir, 'daemon', name));
      writeFileSync(store, '');
      writeFileSync(`${store}-wal`, '');
      expect(singletonHostShutDownCleanly(stateDir, host)).toBe(false);
      rmSync(`${store}-wal`);
      expect(singletonHostShutDownCleanly(stateDir, host)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
