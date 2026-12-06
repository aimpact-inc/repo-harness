import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  Osc7577Error,
  computeOsc7577Mac,
  encodeBase64Utf8,
  encodeOsc7577Clear,
  encodeOsc7577Register,
} from '../../src/core/terminal/osc7577';
import {
  clearOsc7577Resume,
  currentProcessOsc7577Argv,
  registerOsc7577Resume,
  withOsc7577WatchLifecycle,
  withoutOsc7577Token,
  type Osc7577Stdout,
} from '../../src/effects/terminal/osc7577';

describe('OSC 7577 Program Resume encoding', () => {
  test('computes plain SHA-256 mac with :token appended (not HMAC) and encodes register sequence', () => {
    const body = 'pid=42:time=1700000000:argv=YnVu,Y2xpLnRz:cwd=L3RtcC93b3Jr';
    const token = '0123456789abcdef0123456789abcdef';
    const expectedMac = createHash('sha256').update(`${body}:${token}`).digest('hex');

    expect(computeOsc7577Mac(body, token)).toBe(expectedMac);
    expect(expectedMac).toMatch(/^[0-9a-f]{64}$/);
    expect(encodeOsc7577Register({
      pid: 42,
      time: 1700000000,
      argv: ['bun', 'cli.ts'],
      cwd: '/tmp/work',
      token,
    })).toBe(`\x1b]7577;${body}:mac=${expectedMac}\x1b\\`);
  });

  test('encodes UTF-8 arguments and omits :cwd when not provided', () => {
    const argv = ['/usr/bin/bun', 'arg with spaces & 中文', 'x=1:2,3'];
    const token = 'secret-token';
    const expectedBody = `pid=101:time=1700000123:argv=${argv.map(arg => Buffer.from(arg, 'utf8').toString('base64')).join(',')}`;
    const expectedMac = createHash('sha256').update(`${expectedBody}:${token}`).digest('hex');

    for (const sample of ['', 'a', 'ab', 'abc', '中文/path', 'emoji 🚀']) {
      expect(encodeBase64Utf8(sample)).toBe(Buffer.from(sample, 'utf8').toString('base64'));
    }
    expect(encodeOsc7577Register({ pid: 101, time: 1700000123, argv, token }))
      .toBe(`\x1b]7577;${expectedBody}:mac=${expectedMac}\x1b\\`);
  });

  test('encodes signed clear=1 sequence', () => {
    const token = 'fedcba9876543210';
    const expectedBody = 'pid=99:time=1700000999:clear=1';
    const expectedMac = createHash('sha256').update(`${expectedBody}:${token}`).digest('hex');

    expect(encodeOsc7577Clear({ pid: 99, time: 1700000999, token }))
      .toBe(`\x1b]7577;${expectedBody}:mac=${expectedMac}\x1b\\`);
  });

  test('rejects invalid pid, time, argv, cwd, or empty token', () => {
    expect(() => encodeOsc7577Register({ pid: 0, time: 1, argv: ['bun'], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1.5, time: 1, argv: ['bun'], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: 0, argv: ['bun'], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: -5, argv: ['bun'], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: 1, argv: [], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: 1, argv: [''], token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: 1, argv: ['bun'], cwd: '', token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Register({ pid: 1, time: 1, argv: ['bun'], token: '' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Clear({ pid: 0, time: 1, token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Clear({ pid: 1, time: 0, token: 'tok' })).toThrow(Osc7577Error);
    expect(() => encodeOsc7577Clear({ pid: 1, time: 1, token: '' })).toThrow(Osc7577Error);
  });
});

describe('OSC 7577 effects wrapper', () => {
  const makeStdout = (isTTY: boolean) => {
    const writes: string[] = [];
    const stdout: Osc7577Stdout = {
      isTTY,
      write(chunk: string) {
        writes.push(chunk);
        return true;
      },
    };
    return { writes, stdout };
  };

  test('registerOsc7577Resume and clearOsc7577Resume no-op unless HC_TERMINAL_ID, OSC7577_TOKEN, and stdout.isTTY are present', () => {
    const cases: Array<{ env: NodeJS.ProcessEnv; isTTY: boolean }> = [
      { env: { OSC7577_TOKEN: 'tok' }, isTTY: true },
      { env: { HC_TERMINAL_ID: '', OSC7577_TOKEN: 'tok' }, isTTY: true },
      { env: { HC_TERMINAL_ID: 't1' }, isTTY: true },
      { env: { HC_TERMINAL_ID: 't1', OSC7577_TOKEN: '' }, isTTY: true },
      { env: { HC_TERMINAL_ID: 't1', OSC7577_TOKEN: 'tok' }, isTTY: false },
    ];
    for (const entry of cases) {
      const { writes, stdout } = makeStdout(entry.isTTY);
      expect(registerOsc7577Resume({ argv: ['bun', 'cli.ts'], env: entry.env, stdout, pid: 12, nowSec: 1700000000 })).toBe(false);
      expect(clearOsc7577Resume({ env: entry.env, stdout, pid: 12, nowSec: 1700000001 })).toBe(false);
      expect(writes).toEqual([]);
    }
  });

  test('emits matching register and clear sequences when tty and token context are present', () => {
    const { writes, stdout } = makeStdout(true);
    const env = { HC_TERMINAL_ID: 't7', OSC7577_TOKEN: 'tok-abc' };
    expect(registerOsc7577Resume({
      argv: ['bun', 'cli.ts', '--watch'],
      cwd: '/repo',
      env,
      stdout,
      pid: 77,
      nowSec: 1700000100,
    })).toBe(true);
    expect(clearOsc7577Resume({ env, stdout, pid: 77, nowSec: 1700000200 })).toBe(true);
    expect(writes).toEqual([
      encodeOsc7577Register({ pid: 77, time: 1700000100, argv: ['bun', 'cli.ts', '--watch'], cwd: '/repo', token: 'tok-abc' }),
      encodeOsc7577Clear({ pid: 77, time: 1700000200, token: 'tok-abc' }),
    ]);
  });

  test('withoutOsc7577Token strips OSC7577_TOKEN without mutating input', () => {
    const original: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HC_TERMINAL_ID: 't4',
      OSC7577_TOKEN: 'secret-value',
    };
    const cleaned = withoutOsc7577Token(original, 'darwin');
    expect(cleaned).toEqual({ PATH: '/usr/bin', HC_TERMINAL_ID: 't4' });
    expect('OSC7577_TOKEN' in cleaned).toBe(false);
    expect(original.OSC7577_TOKEN).toBe('secret-value');

    const winOriginal: NodeJS.ProcessEnv = { Path: 'C:\\bin', osc7577_token: 'secret-win' };
    expect(withoutOsc7577Token(winOriginal, 'win32')).toEqual({ Path: 'C:\\bin' });
  });

  test('currentProcessOsc7577Argv preserves execArgv between executable and script', () => {
    expect(currentProcessOsc7577Argv(['/bin/bun', '/cli.ts', 'board'], ['--no-env-file', '--config=/dev/null']))
      .toEqual(['/bin/bun', '--no-env-file', '--config=/dev/null', '/cli.ts', 'board']);
    expect(currentProcessOsc7577Argv(['/bin/bun', '/cli.ts'], [])).toEqual(['/bin/bun', '/cli.ts']);
  });

  test('withOsc7577WatchLifecycle registers at start, scrubs token, clears on SIGINT and non-signal exit, and leaves SIGHUP/SIGTERM untrapped', async () => {
    const hupBefore = process.listenerCount('SIGHUP');
    const termBefore = process.listenerCount('SIGTERM');
    const { writes, stdout } = makeStdout(true);
    let clock = 1700000300;
    const env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: 't9', OSC7577_TOKEN: 'watch-secret' };

    await withOsc7577WatchLifecycle(
      { argv: ['bun', 'cli.ts', 'board', 'attention', '--watch'], cwd: '/repo', env, stdout, pid: 90, nowSec: () => clock, scrubTokenFromEnv: true },
      async (signal) => {
        expect('OSC7577_TOKEN' in env).toBe(false);
        expect(process.listenerCount('SIGHUP')).toBe(hupBefore);
        expect(process.listenerCount('SIGTERM')).toBe(termBefore);
        expect(signal.aborted).toBe(false);
        clock = 1700000310;
        process.emit('SIGINT');
        expect(signal.aborted).toBe(true);
      },
    );

    expect(writes).toEqual([
      encodeOsc7577Register({ pid: 90, time: 1700000300, argv: ['bun', 'cli.ts', 'board', 'attention', '--watch'], cwd: '/repo', token: 'watch-secret' }),
      encodeOsc7577Clear({ pid: 90, time: 1700000310, token: 'watch-secret' }),
    ]);

    const errHarness = makeStdout(true);
    let errClock = 1700000400;
    await expect(withOsc7577WatchLifecycle(
      { argv: ['bun', 'cli.ts', 'board', 'advisor-timer', '--watch'], cwd: '/repo', env: { HC_TERMINAL_ID: 't10', OSC7577_TOKEN: 'err-tok' }, stdout: errHarness.stdout, pid: 91, nowSec: () => errClock },
      async () => {
        errClock = 1700000405;
        throw new Error('fatal_watch_error');
      },
    )).rejects.toThrow('fatal_watch_error');
    expect(errHarness.writes).toEqual([
      encodeOsc7577Register({ pid: 91, time: 1700000400, argv: ['bun', 'cli.ts', 'board', 'advisor-timer', '--watch'], cwd: '/repo', token: 'err-tok' }),
      encodeOsc7577Clear({ pid: 91, time: 1700000405, token: 'err-tok' }),
    ]);
  });
});
