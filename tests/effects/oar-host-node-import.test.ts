import { expect, test } from 'bun:test';
import { execFileSync, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stopOwnedTree, type OarProcessEntry } from '../../src/effects/review-runner/task-oar-host';

const root = join(import.meta.dir, '../..');
test('the actual external-package OAR host bundle imports under Node 24 without loading TypeScript dependencies', async () => {
  const executable = Bun.which('node', { PATH: process.env.PATH ?? '' });
  if (!executable) throw new Error('OAR host import fixture requires Node 24 on PATH');
  const node = realpathSync(executable);
  const runtime = JSON.parse(execFileSync(node, ['-p', 'JSON.stringify({node:process.versions.node,bun:process.versions.bun})'], { encoding: 'utf8', timeout: 10_000 }));
  expect(runtime.bun).toBeUndefined();expect(runtime.node).toMatch(/^24\./);
  const directory = join(root, 'dist');mkdirSync(directory, { recursive: true });
  const outfile = join(directory, `oar-host-import-${randomUUID()}.mjs`);
  try {
    const build = await Bun.build({ entrypoints: [join(root, 'src/effects/review-runner/task-oar-host.ts')],
      target: 'node', format: 'esm', packages: 'external', outdir: directory, naming: basename(outfile) });
    expect(build.success, build.logs.map(String).join('\n')).toBe(true);
    expect(readFileSync(outfile, 'utf8')).not.toContain('bun:ffi');
    // This must execute Node, not Bun's TS-aware importer. No session/provider starts on import.
    const output = execFileSync(node, ['--input-type=module', '-e',
      `await import(${JSON.stringify(pathToFileURL(outfile).href)});process.stdout.write('node-host-import-ok')`],
      { cwd: root, encoding: 'utf8', timeout: 30_000 });
    expect(output).toBe('node-host-import-ok');
  } finally { rmSync(outfile, { force: true }); }
}, 60_000);

test('win32 stopOwnedTree avoids ps and SIGSTOP, filters stale parent PIDs, and confirms exit via start times', async () => {
  const signals: [number, NodeJS.Signals][] = [];
  const commands: string[] = [];
  const alive = new Map<number, string>([
    [100, 'win32:1000'],
    [200, 'win32:2000'],
    [250, 'win32:2100'],
    [300, 'win32:500'], // stale ppid=100 from an earlier exited parent
  ]);
  let pass = 0;
  const spawnProcess = ((file: string) => {
    commands.push(file);
    expect(file).toBe('powershell.exe');
    pass++;
    const lines = [
      '100 1 win32:1000',
      '300 100 win32:500',
      '999 100 win32:9999', // the powershell.exe probe itself (excluded by pid)
      ...(pass === 1 ? ['200 100 win32:2000'] : []),
      ...(pass === 2 ? ['250 200 win32:2100'] : []),
    ];
    return { status: 0, stdout: `${lines.join('\r\n')}\r\n`, stderr: '', pid: 999, signal: null, output: [] } as unknown as SpawnSyncReturns<string>;
  }) as unknown as typeof import('node:child_process').spawnSync;

  await stopOwnedTree(1000, async () => {}, {
    platform: 'win32',
    pid: 100,
    now: () => 1000,
    spawnProcess,
    signalProcess: (pid, sig) => { signals.push([pid, sig]); alive.delete(pid); },
    windowsStartTime: pid => alive.get(pid) ?? null,
  });
  expect(commands).toEqual(['powershell.exe', 'powershell.exe', 'powershell.exe']);
  expect(signals).toEqual([[200, 'SIGKILL'], [250, 'SIGKILL']]);

  let clock = 1000;
  const stuck: OarProcessEntry[] = [{ pid: 100, ppid: 1, start: 'win32:1000' }, { pid: 201, ppid: 100, start: 'win32:2000' }];
  await expect(stopOwnedTree(1000, async () => { clock = 6000; }, {
    platform: 'win32',
    pid: 100,
    now: () => clock,
    windowsProcessTable: () => stuck,
    signalProcess: () => {},
    spawnProcess: () => { throw new Error('unexpected ps'); },
  })).rejects.toThrow('OAR_HOST_DEADLINE_STOP_INCOMPLETE');
});

test('POSIX stopOwnedTree retains ps, SIGSTOP, and SIGKILL sequence', async () => {
  const signals: [number, NodeJS.Signals][] = [];
  const commands: string[][] = [];
  const live = new Set([200]);
  const spawnProcess = ((file: string, args: readonly string[]) => {
    commands.push([file, ...args]);
    const stdout = live.has(200) ? ' 200 100 Sat Dec  5 09:00:00 2026\n 999 100 Sat Dec  5 09:00:01 2026\n' : '';
    return { status: 0, stdout, stderr: '', pid: 999, signal: null, output: [] } as unknown as SpawnSyncReturns<string>;
  }) as unknown as typeof import('node:child_process').spawnSync;

  await stopOwnedTree(1000, async () => {}, {
    platform: 'darwin',
    pid: 100,
    now: () => 1000,
    spawnProcess,
    signalProcess: (pid, sig) => { signals.push([pid, sig]); if (sig === 'SIGKILL') live.delete(pid); },
  });
  expect(commands.every(cmd => cmd.join(' ') === 'ps -A -o pid=,ppid=,lstart=')).toBe(true);
  expect(signals).toEqual([[200, 'SIGSTOP'], [200, 'SIGKILL']]);
});
