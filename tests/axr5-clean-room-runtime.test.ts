import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanRoomEnvironment,
  finishCleanRoom,
  singletonHostStateScoped,
  stopArchctxDaemon,
} from '../scripts/lib/axr5-clean-room-runtime';
import { resolveCompatibleNodeRuntime, resolvePackageLocalArchctx } from '../src/effects/architecture/archctx-provider';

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

  test('stops the daemon through archctx daemon stop and fails closed on an unclean stop', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'axr5-daemon-stop-')));
    try {
      const nodeBin = resolveCompatibleNodeRuntime(process.env);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      expect(stopArchctxDaemon({ nodeBin, archctxBin: resolvePackageLocalArchctx().binaryPath, stateDir })).toBe('not-running');

      const unclean = join(dir, 'archctx-unclean.mjs');
      const leftover = join(stateDir, 'daemon', 'archctxd.json');
      writeFileSync(unclean, `process.stdout.write(JSON.stringify({ ok: false, requestId: 'daemon.stop', error: { code: 'AC_PRECONDITION_FAILED', reasonCode: 'daemon-stop-unclean', facts: { leftovers: [${JSON.stringify(leftover)}], leftoverCount: 1 } } }) + '\\n'); process.exit(1);\n`);
      expect(() => stopArchctxDaemon({ nodeBin, archctxBin: unclean, stateDir })).toThrow('daemon-stop-unclean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('accepts daemon artifacts only in the state daemon directory', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'axr5-scope-')));
    try {
      const stateDir = join(root, 'state');
      const home = join(root, 'home');
      mkdirSync(join(stateDir, 'daemon'), { recursive: true });
      mkdirSync(home);
      for (const name of ['archctxd.json', 'archctxd.lockdb', 'archctxd.log', 'archctxd.sock']) writeFileSync(join(stateDir, 'daemon', name), '');
      const host = { running: true, pid: 2 ** 22 + 7, daemonDir: join(stateDir, 'daemon'), socketPath: join(stateDir, 'daemon', 'archctxd.sock') };
      expect(singletonHostStateScoped(stateDir, host, [home])).toBe(true);
      expect(singletonHostStateScoped(stateDir, { ...host, socketPath: join(home, 'archctxd.sock') }, [home])).toBe(false);
      writeFileSync(join(home, 'archctxd.sock'), '');
      expect(singletonHostStateScoped(stateDir, host, [home])).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
