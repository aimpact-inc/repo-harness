import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpWorkspace } from '../helpers/repo-fixture';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertProcessProof, assertSessionDirectory, processProofAlive } from '../../src/effects/terminal/task-session-record';
import { ensureSessionDirectory, processIdentity, writeSessionBytes, type SessionProcessPorts } from '../../src/effects/terminal/task-session-io';
import { requestOutbox } from '../../src/effects/terminal/runtime-closeout';
// POSIX process.kill(pid, 0) probe error handling; win32 verifies kernel creation time via windowsStartTime instead (#3933).
test.skipIf(process.platform === 'win32').each(['ESRCH', 'EPERM', 'EINVAL', undefined])('process liveness: provider probe %s retains identity checks', code => {
  const proof = { pid: process.pid, identity: processIdentity(process.pid) };
  const error = Object.assign(new Error('provider probe failed'), { code });
  const probe = spyOn(process, 'kill').mockImplementation(() => { throw error; });
  try {
    if (code === 'EPERM') {
      expect(processProofAlive(proof)).toBe(true);
      expect(() => processProofAlive({ ...proof, identity: `${proof.identity}-changed` })).toThrow('task_agent_process_identity_lost');
      expect(probe.mock.calls).toEqual([[proof.pid, 0], [proof.pid, 0], [proof.pid, 0]]);
    } else if (code === 'ESRCH') expect(processProofAlive(proof)).toBe(false);
    else expect(() => processProofAlive(proof)).toThrow(error);
  } finally { probe.mockRestore(); }
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
test.if(process.platform === 'win32')('win32 process liveness verifies a real child start time and clears on exit', async () => {
  const child = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.sleep(30_000);'], {
    stdout: 'pipe', stderr: 'ignore',
  });
  try {
    const reader = child.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    const proof = { pid: child.pid, identity: processIdentity(child.pid) };
    expect(proof.identity).toMatch(/^win32:\d+$/u);
    expect(() => assertProcessProof(proof)).not.toThrow();
    expect(processProofAlive(proof)).toBe(true);
    expect(() => processProofAlive({ ...proof, identity: `${proof.identity}-changed` })).toThrow('task_agent_process_identity_lost');
    child.kill();
    await child.exited;
    expect(processProofAlive(proof)).toBe(false);
    expect(() => assertProcessProof(proof)).toThrow('task_agent_process_identity_lost');
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
  }
});

test('win32 task-session verification uses the process start time without ps', () => {
  let startTime: string | null = 'win32:134000000000000000';
  const ports: SessionProcessPorts = {
    platform: 'win32',
    windowsStartTime: pid => { expect(pid).toBe(process.pid); return startTime; },
    execFile: () => { throw new Error('unexpected ps'); },
  };
  const proof = { pid: process.pid, identity: processIdentity(process.pid, ports) };
  expect(proof.identity).toBe(startTime);
  expect(() => assertProcessProof(proof, ports)).not.toThrow();
  expect(processProofAlive(proof, ports)).toBe(true);
  startTime = 'win32:134000000000000001';
  expect(() => processProofAlive(proof, ports)).toThrow('task_agent_process_identity_lost');
  startTime = null;
  expect(processProofAlive(proof, ports)).toBe(false);
  expect(() => assertProcessProof(proof, ports)).toThrow('task_agent_process_identity_lost');
});

test('POSIX task-session verification retains both ps reads', () => {
  const pid = process.pid;
  const started = `${pid} ${pid} Sat Dec  5 09:00:00 2026`;
  const commands: string[][] = [];
  const ports: SessionProcessPorts = {
    platform: 'darwin',
    windowsStartTime: () => { throw new Error('unexpected Windows start time'); },
    execFile: (file, args) => {
      commands.push([file, ...args]);
      return args.at(-1)?.endsWith('comm=') ? `${started} bun` : `${started} S+`;
    },
  };
  expect(processProofAlive({ pid, identity: `${started} bun` }, ports)).toBe(true);
  expect(commands).toEqual([
    ['ps', '-p', String(pid), '-o', 'pid=,pgid=,lstart=,comm='],
    ['ps', '-p', String(pid), '-o', 'pid=,pgid=,lstart=,stat='],
  ]);
});

test('win32 session paths walk nested directories and reject a parent traversal', () => {
  const root = tmpWorkspace('session-path'); roots.push(root);
  const dir = join(root, 'a', 'b');
  ensureSessionDirectory(root, dir, 'win32');
  expect(() => assertSessionDirectory(root, dir, 'win32')).not.toThrow();
  expect(() => ensureSessionDirectory(dir, root, 'win32')).toThrow('task_agent_unsafe_directory');
  expect(() => assertSessionDirectory(dir, root, 'win32')).toThrow('task_agent_unsafe_directory');
});

test('win32 session artifacts fsync the file and skip directory fsync', () => {
  const root = tmpWorkspace('session-flush'); roots.push(root);
  const path = join(root, 'artifact.json');
  const fsync = fs.fsyncSync;
  const flush = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    expect(fs.fstatSync(fd).isFile()).toBe(true);
    fsync(fd);
  });
  try {
    writeSessionBytes(path, '{}', true, 'win32');
    expect(flush).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, 'utf8')).toBe('{}');
  } finally { flush.mockRestore(); }
});

test('win32 and POSIX outbox paths use platform separators instead of slash splits', () => {
  const key = 'a'.repeat(64);
  const winBinding = { execution_root: 'C:\\worktree' };
  expect(requestOutbox(winBinding, `C:\\primary\\.ai\\harness\\runs\\task-agents\\${key}`, 'win32'))
    .toBe(`C:\\worktree\\.ai\\harness\\runs\\task-agent-outbox\\${key}`);
  expect(() => requestOutbox(winBinding, 'C:\\', 'win32')).toThrow('task_agent_unsafe_directory');

  const posixBinding = { execution_root: '/worktree' };
  expect(requestOutbox(posixBinding, `/primary/.ai/harness/runs/task-agents/${key}`, 'darwin'))
    .toBe(`/worktree/.ai/harness/runs/task-agent-outbox/${key}`);
});
