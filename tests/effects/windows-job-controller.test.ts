import { describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const testWindows = process.platform === 'win32' ? test : test.skip;
const RESPONSE_TIMEOUT_MS = 15_000;
// The CI runner gives each test file a fresh LOCALAPPDATA. The first
// powershell.exe of a file then starts without a module analysis cache.
// The first Job controller test took 3.6-13.9 s on windows-latest; warm ones take <1 s.
const COLD_CONTROLLER_RESPONSE_TIMEOUT_MS = 30_000;

function nextJsonLine(
  child: ChildProcessWithoutNullStreams,
  label: string,
  timeoutMs = RESPONSE_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    let stderr = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${label}${stderr ? `: ${stderr.trim()}` : ''}`));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout.removeListener('data', onData);
      child.stderr.removeListener('data', onStderr);
      child.removeListener('error', onError);
      child.removeListener('close', onClose);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number | null): void => {
      cleanup();
      reject(new Error(`child closed before JSON response (code=${String(code)})${stderr ? `: ${stderr.trim()}` : ''}`));
    };
    const onStderr = (chunk: Buffer | string): void => {
      stderr += String(chunk);
    };
    const onData = (chunk: Buffer | string): void => {
      buffered += String(chunk);
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      cleanup();
      try { resolve(JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>); }
      catch (error) { reject(error); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onClose);
  });
}

async function waitForProcessAbsence(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return true; }
    await Bun.sleep(10);
  }
  try { process.kill(pid, 0); return false; } catch { return true; }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('operator supervised read protocol', () => {
  test('the read process exits through the cooperative cancel protocol before it is started', async () => {
    const collector = spawn(process.execPath, [join(ROOT, 'src/effects/operator/task-read-process.ts')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const response = nextJsonLine(collector, 'collector cancellation response');
      collector.stdin.write('{"type":"cancel"}\n');
      expect(await response).toEqual({ ok: false, cancelled: true });
      await new Promise<void>((resolve) => collector.once('close', () => resolve()));
    } finally {
      collector.stdin.end();
    }
  });

  testWindows.each([false,true])('Windows Job controller terminates collector and descendants before cleanup acknowledgement, synchronous child=%s', async (synchronous) => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'repo-harness-windows-job-'));
    const fixture = join(fixtureRoot, 'collector.js');
    writeFileSync(fixture, [
      "const { createInterface } = require('node:readline');",
      "const { spawn, execFileSync } = require('node:child_process');",
      "let descendant = null;",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  const request = JSON.parse(line);',
      "  if (request.type === 'start' && descendant === null) {",
      "    descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "    process.stdout.write(JSON.stringify({ collector_pid: process.pid, descendant_pid: descendant.pid }) + '\\n');",
      ...(synchronous ? ["    execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });"] : []),
      '  }',
      '});',
    ].join('\n'));
    const controller = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(ROOT, 'assets/operator/windows-job-controller.ps1'),
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let collectorPid = 0;
    let descendantPid = 0;
    try {
      const assigned = nextJsonLine(controller, 'controller assignment response', COLD_CONTROLLER_RESPONSE_TIMEOUT_MS);
      controller.stdin.write(`${JSON.stringify({ type: 'launch', executable: process.execPath, collector_path: fixture })}\n`);
      expect(await assigned).toEqual({ type: 'assigned' });

      const started = nextJsonLine(controller, 'collector identity response');
      controller.stdin.write('{"type":"start","protocol":1}\n');
      const identities = await started;
      collectorPid = Number(identities.collector_pid);
      descendantPid = Number(identities.descendant_pid);
      if (!Number.isSafeInteger(collectorPid) || collectorPid < 1 || !Number.isSafeInteger(descendantPid) || descendantPid < 1) {
        throw new Error(`invalid collector identities: ${JSON.stringify(identities)}`);
      }

      const acknowledged = nextJsonLine(controller, 'controller cleanup acknowledgement');
      controller.stdin.write('{"type":"cancel"}\n');
      controller.stdin.write('{"type":"terminate"}\n');
      expect(await acknowledged).toEqual({ type: 'cleanup_ack' });
      await new Promise<void>((resolve) => controller.once('close', () => resolve()));
      expect(await waitForProcessAbsence(collectorPid)).toBe(true);
      expect(await waitForProcessAbsence(descendantPid)).toBe(true);
    } finally {
      controller.stdin.end();
      controller.kill('SIGKILL');
      if (collectorPid > 0) {
        try { process.kill(collectorPid, 'SIGKILL'); } catch { /* Job cleanup already removed it */ }
      }
      if (descendantPid > 0) {
        try { process.kill(descendantPid, 'SIGKILL'); } catch { /* Job cleanup already removed it */ }
      }
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 45_000);

  testWindows('a bare PID is rejected and cannot redirect Job cleanup to an unrelated process identity', async () => {
    const controller = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(ROOT, 'assets/operator/windows-job-controller.ps1'),
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const failed = nextJsonLine(controller, 'invalid launch rejection');
      controller.stdin.write(`${JSON.stringify({
        type: 'assign',
        collector_pid: unrelated.pid,
      })}\n`);
      expect(await failed).toEqual({ type: 'cleanup_failed' });
      await new Promise<void>((resolve) => controller.once('close', () => resolve()));
      expect(processIsAlive(unrelated.pid!)).toBe(true);
    } finally {
      controller.stdin.end();
      controller.kill('SIGKILL');
      unrelated.kill('SIGKILL');
    }
  }, 30_000);
});
