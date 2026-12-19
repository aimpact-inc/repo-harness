import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpWorkspace } from '../helpers/repo-fixture';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertProcessProof, assertSessionDirectory, processProofAlive, type TerminalTaskBinding } from '../../src/effects/terminal/task-session-record';
import { ensureSessionDirectory, processIdentity, writeSessionBytes, type SessionProcessPorts } from '../../src/effects/terminal/task-session-io';
import { assertTaskBinding, assertTerminalProcess, requestOutbox, type TerminalProcessPorts } from '../../src/effects/terminal/runtime-closeout';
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

test('win32 and POSIX terminal process verification checks identity and command line without ps on win32', () => {
  const command = ['C:\\node\\node.exe', '--disable-sigusr1', 'C:\\repo\\dist\\hook-entry.js', 'C:\\tmp\\spec.json'];
  let startTime: string | null = 'win32:134000000000000000';
  let commandLine: string | null = '"C:\\node\\node.exe" --disable-sigusr1 "C:\\repo\\dist\\hook-entry.js" C:\\tmp\\spec.json';
  const winPorts: TerminalProcessPorts = {
    platform: 'win32',
    windowsStartTime: pid => { expect(pid).toBe(process.pid); return startTime; },
    windowsCommandLine: pid => { expect(pid).toBe(process.pid); return commandLine; },
    execFile: () => { throw new Error('unexpected ps'); },
  };
  const proof = { pid: process.pid, identity: startTime };
  expect(() => assertTerminalProcess(proof, command, winPorts)).not.toThrow();
  commandLine = command.join(' ');
  expect(() => assertTerminalProcess(proof, command, winPorts)).not.toThrow();
  const binding: TerminalTaskBinding = {
    protocol: 2, runtime: 'terminal', repository_id: 'repo-1', execution_root: 'C:\\repo', task: 'task-1',
    role: 'deep-reasoner', harness_kind: 'codex', max_requests: 3, command,
    ownership: { disposition: 'created', intent_id: 'intent-1' },
    provider: { ...proof, ownership: { disposition: 'created', intent_id: 'intent-1' } },
  };
  expect(() => assertTaskBinding(binding, false, winPorts)).not.toThrow();
  commandLine = '"C:\\node\\node.exe" --disable-sigusr1 C:\\repo\\dist\\hook-entry.js C:\\tmp\\other.json';
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_terminal_host_command_mismatch');
  commandLine = null;
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_terminal_host_command_mismatch');
  startTime = 'win32:134000000000000001';
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_process_identity_lost');
  startTime = null;
  expect(() => assertTaskBinding(binding, false, winPorts)).toThrow('task_agent_provider_exited');

  const posixCmd = ['/usr/local/bin/node', '--disable-sigusr1', '/repo/dist/hook-entry.js', '/tmp/spec.json'];
  const started = `${process.pid} ${process.pid} Sat Dec  5 09:00:00 2026`;
  const commands: string[][] = [];
  const posixPorts: TerminalProcessPorts = {
    platform: 'darwin',
    windowsStartTime: () => { throw new Error('unexpected Windows start time'); },
    windowsCommandLine: () => { throw new Error('unexpected Windows command line'); },
    execFile: (file, args, options) => {
      commands.push([file, ...args]);
      if (args.at(-1) === 'args=') {
        expect(options.env?.LC_ALL).toBe('en_US.UTF-8');
        return posixCmd.join(' ');
      }
      return `${started} node`;
    },
  };
  expect(() => assertTerminalProcess({ pid: process.pid, identity: `${started} node` }, posixCmd, posixPorts)).not.toThrow();
  expect(commands).toEqual([
    ['ps', '-p', String(process.pid), '-o', 'pid=,pgid=,lstart=,comm='],
    ['ps', '-ww', '-p', String(process.pid), '-o', 'args='],
  ]);
});

test('win32 and POSIX outbox paths use platform separators instead of slash splits', () => {
  const key = 'a'.repeat(64);
  const winBinding = { execution_root: 'C:\\worktree' } as TerminalTaskBinding;
  expect(requestOutbox(winBinding, `C:\\primary\\.ai\\harness\\runs\\task-agents\\${key}`, 'win32'))
    .toBe(`C:\\worktree\\.ai\\harness\\runs\\task-agent-outbox\\${key}`);
  expect(() => requestOutbox(winBinding, 'C:\\', 'win32')).toThrow('task_agent_unsafe_directory');

  const posixBinding = { execution_root: '/worktree' } as TerminalTaskBinding;
  expect(requestOutbox(posixBinding, `/primary/.ai/harness/runs/task-agents/${key}`, 'darwin'))
    .toBe(`/worktree/.ai/harness/runs/task-agent-outbox/${key}`);
});
