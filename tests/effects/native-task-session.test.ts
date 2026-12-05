import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindNativeTaskSession } from '../../src/effects/terminal/native-task-session';
import { assertProcessProof, assertSessionDirectory, processProofAlive, type NativeTaskSessionBinding, type TerminalTaskBinding } from '../../src/effects/terminal/task-session-record';
import { ensureSessionDirectory, processIdentity, writeSessionBytes, type SessionProcessPorts } from '../../src/effects/terminal/task-session-io';
import { assertTaskBinding, assertTerminalProcess, requestOutbox, type TerminalProcessPorts } from '../../src/effects/terminal/runtime-closeout';
import { isSafeContextRef } from '../../src/effects/terminal/task-session';
import { reviewOutputDirectory } from '../../src/effects/review-runner/task-review-runner';
import { bindTaskRuntimeFixture } from '../helpers/engineer-runtime-fixture';
import { tmpWorkspace, initGitRepo, commitAll, run } from '../helpers/repo-fixture';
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

test('win32 and POSIX context_ref checks reject traversal, cross-drive, and absolute paths', () => {
  expect(isSafeContextRef('C:\\repo', 'sub\\context.md', 'C:\\repo\\sub\\context.md', 'win32')).toBe(true);
  expect(isSafeContextRef('C:\\repo', '..\\outside.md', 'C:\\outside.md', 'win32')).toBe(false);
  expect(isSafeContextRef('C:\\repo', 'sub\\..\\..\\outside.md', 'C:\\outside.md', 'win32')).toBe(false);
  expect(isSafeContextRef('C:\\repo', 'other.md', 'D:\\outside.md', 'win32')).toBe(false);
  expect(isSafeContextRef('C:\\repo', 'C:\\repo\\context.md', 'C:\\repo\\context.md', 'win32')).toBe(false);
  expect(isSafeContextRef('/repo', 'sub/context.md', '/repo/sub/context.md', 'darwin')).toBe(true);
  expect(isSafeContextRef('/repo', '../outside.md', '/outside.md', 'darwin')).toBe(false);
  expect(isSafeContextRef('/repo', '/repo/context.md', '/repo/context.md', 'darwin')).toBe(false);
});

test('win32 and POSIX terminal process verification checks identity and command line without ps on win32', () => {
  const command = ['C:\\node\\node.exe', '--disable-sigusr1', 'C:\\repo\\dist\\oar-review-host.js', 'C:\\tmp\\spec.json'];
  let startTime: string | null = 'win32:134000000000000000';
  let commandLine: string | null = '"C:\\node\\node.exe" --disable-sigusr1 "C:\\repo\\dist\\oar-review-host.js" C:\\tmp\\spec.json';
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
  commandLine = '"C:\\node\\node.exe" --disable-sigusr1 C:\\repo\\dist\\oar-review-host.js C:\\tmp\\other.json';
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_terminal_host_command_mismatch');
  commandLine = null;
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_terminal_host_command_mismatch');
  startTime = 'win32:134000000000000001';
  expect(() => assertTerminalProcess(proof, command, winPorts)).toThrow('task_agent_process_identity_lost');
  startTime = null;
  expect(() => assertTaskBinding(binding, false, winPorts)).toThrow('task_agent_provider_exited');

  const posixCmd = ['/usr/local/bin/node', '--disable-sigusr1', '/repo/dist/oar-review-host.js', '/tmp/spec.json'];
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
  expect(reviewOutputDirectory('C:\\reviewer', 'C:\\primary', 'task-1', 'deep-reasoner', {
    platform: 'win32',
    sessionDirectory: () => `C:\\primary\\.ai\\harness\\runs\\task-agents\\${key}`,
  })).toBe(`C:\\reviewer\\.ai\\harness\\runs\\task-agent-outbox\\${key}`);
  expect(() => requestOutbox(winBinding, 'C:\\', 'win32')).toThrow('task_agent_unsafe_directory');

  const posixBinding = { execution_root: '/worktree' } as TerminalTaskBinding;
  expect(requestOutbox(posixBinding, `/primary/.ai/harness/runs/task-agents/${key}`, 'darwin'))
    .toBe(`/worktree/.ai/harness/runs/task-agent-outbox/${key}`);
  expect(reviewOutputDirectory('/reviewer', '/primary', 'task-1', 'deep-reasoner', {
    platform: 'darwin',
    sessionDirectory: () => `/primary/.ai/harness/runs/task-agents/${key}`,
  })).toBe(`/reviewer/.ai/harness/runs/task-agent-outbox/${key}`);
});

// Protocol fixtures only: the offline Herdr transport and ready file do not
// prove a native provider start/resume or a real Herdr pane.
async function fixture(host: NativeTaskSessionBinding['host'] = 'codex') {
  const root = tmpWorkspace('native-task-session'); roots.push(root); initGitRepo(root);
  run('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], root);
  writeFileSync(join(root, 'README.md'), 'fixture'); commitAll(root, 'initial');
  const home = tmpWorkspace('native-task-session-authority'); roots.push(home);
  const bound = await bindTaskRuntimeFixture(root, { authorityHome: home, repositoryId: '123456', issueId: '987654', harness_kind: host });
  const ready = join(root, 'controlled-ready.json');
  const publish = (session_id: string, pid = bound.binding.provider.pid, fixture = false) => writeFileSync(ready, JSON.stringify({ pid, session_id, fixture }));
  publish('native-provider-thread');
  const input = { repo_root: root, binding: bound.binding, ready_path: ready };
  return { root, bound, publish, input };
}
test.each(['claude', 'codex', 'pi'] as const)('%s controlled native identity binds the exact public-lifecycle session and cannot be reassigned', async host => {
  const f = await fixture(host);
  expect(existsSync(join(f.bound.dir, 'native-session.json'))).toBe(false);
  expect(existsSync(join(f.bound.dir, 'inbox-1.json'))).toBe(false);
  const first = bindNativeTaskSession(f.input);
  const path = join(f.bound.dir, 'native-session.json'), bytes = readFileSync(path, 'utf8');
  expect(first).toMatchObject({ host, native_session_id: 'native-provider-thread', task: f.bound.binding.task, role: f.bound.binding.role });
  expect(first.session_binding_sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(bindNativeTaskSession(f.input)).toEqual(first); expect(readFileSync(path, 'utf8')).toBe(bytes);
  f.publish('different-native-thread');
  expect(() => bindNativeTaskSession(f.input)).toThrow('native_task_session_identity_changed');
  expect(readFileSync(path, 'utf8')).toBe(bytes);
});
test.each(['claude', 'codex', 'pi'] as const)('%s foreign process, scripted identity, changed binding and closed session cannot supply native attribution', async host => {
  const f = await fixture(host);
  f.publish('native-provider-thread', f.bound.binding.provider.pid + 1);
  expect(() => bindNativeTaskSession(f.input)).toThrow('native_task_session_host_mismatch');
  f.publish('native-provider-thread', f.bound.binding.provider.pid, true);
  expect(() => bindNativeTaskSession(f.input)).toThrow('native_task_session_host_mismatch');
  f.publish('native-provider-thread');
  expect(() => bindNativeTaskSession({ ...f.input, binding: { ...f.bound.binding, max_requests: 2 } })).toThrow('native_task_session_binding_changed');
  writeFileSync(join(f.bound.dir, 'closed.json'), '{}');
  expect(() => bindNativeTaskSession(f.input)).toThrow();
});

import { randomUUID } from 'node:crypto';
import { preparePrePromptInbox, commitPrePromptInbox } from '../../src/effects/review-runner/task-pre-prompt-inbox';
import { consumePrePromptInbox, recordPrePromptInboxAccepted } from '../../src/effects/review-runner/task-pre-prompt-inbox-consumer';
import { buildTaskMessageEvent } from '../../src/core/fleet/admitted-task-message';
import { sendTaskMessage, readTaskMessageDelivery } from '../../src/effects/fleet/task-inbox';
import type { TaskRequest } from '../../src/core/review/runner-port';
import { OAR_OBSERVATION_PROTOCOL, oarObservationFile, type OarObservationSnapshot } from '../../src/effects/terminal/task-runtime-observation';
function requestFor(f: Awaited<ReturnType<typeof fixture>>, bindingDigest: string): TaskRequest {
  return { protocol: 2, task: f.bound.binding.task, role: f.bound.binding.role, round: 1, request_id: randomUUID(),
    task_admission: f.bound.admission, session_binding_sha256: bindingDigest,
    context_ref: join(f.root, 'context-1.txt'), source_ref: join(f.root, 'source.txt'), context_sha256: `sha256:${'a'.repeat(64)}`,
    result_ref: join(f.root, 'result-1.json'), result_contract: { required_fields: ['request_id','context_sha256','value'], atomic_write: 'temp_rename' } };
}
async function inboxFixture(host: NativeTaskSessionBinding['host'] = 'codex') {
  const f = await fixture(host), native = bindNativeTaskSession(f.input);
  const event = buildTaskMessageEvent({ message_id: randomUUID(), task_id: f.bound.binding.task,
    task_identity: { repository_id: f.bound.admission.identity.repository_id, issue_id: f.bound.admission.identity.issue_id, campaign_id: f.bound.admission.identity.campaign_id },
    admission_sha256: f.bound.admission.approval.admission_sha256, scope: 'claim', target_claim: f.bound.source.authority.claim,
    sender_kind: 'operator', sender_id: 'fixture-owner', sender_trust: 'local_operator', audience: 'owner',
    body: 'Untrusted message: inspect the changed requirement.', created_at: new Date().toISOString(), in_reply_to: null });
  sendTaskMessage({ repo_root: f.root, source: f.bound.source, event });
  return { ...f, native, event, request: requestFor(f, native.session_binding_sha256) };
}
test.each(['claude', 'codex', 'pi'] as const)('%s reservation and unknown send stay pending; exact accepted host proof commits once without replay', async host => {
  const f = await inboxFixture(host);
  const receiptInput = { repo_root: f.root, execution_worktree: f.bound.binding.execution_root, source: f.bound.source, task_id: f.request.task,
    recipient: { kind: 'claim' as const, claim: f.bound.source.authority.claim }, message_id: f.event.message_id };
  expect(readTaskMessageDelivery(receiptInput).receipt).toBeNull();
  expect(() => readTaskMessageDelivery({ ...receiptInput, execution_worktree: undefined })).toThrow('recipient worktree does not match admitted session');
  expect(() => readTaskMessageDelivery({ ...receiptInput, execution_worktree: f.bound.approved.source.authorityHome })).toThrow('recipient worktree does not match admitted session');
  f.request.pre_prompt_inbox = preparePrePromptInbox({ source: f.bound.source, request: f.request });
  const first = f.request.pre_prompt_inbox;
  expect(preparePrePromptInbox({ source: f.bound.source, request: f.request })).toEqual(first);
  expect(readTaskMessageDelivery(receiptInput).receipt).toBeNull();
  expect(commitPrePromptInbox({ source: f.bound.source, request: f.request })).toEqual({status:'pending'});
  if (first.status !== 'bound') throw Error('expected companion');
  const bytes = readFileSync(first.path, 'utf8');
  rmSync(first.path); // Crash during preparation can recover the same immutable reservation.
  expect(preparePrePromptInbox({ source: f.bound.source, request: f.request })).toEqual(first);
  expect(readFileSync(first.path, 'utf8')).toBe(bytes);
  const consumed_at = Date.now();
  const consume = { request: f.request, requestDirectory: f.bound.dir, native_session_id: f.native.native_session_id, host };
  const text = consumePrePromptInbox(consume);
  expect(text).toContain(f.event.body);expect(text).toContain('untrusted');
  expect(readTaskMessageDelivery(receiptInput).receipt).toBeNull();
  // Publication and transport ACK are not prompt acceptance.
  writeFileSync(join(f.bound.dir,'request-1.json'),JSON.stringify(f.request));
  writeFileSync(join(f.bound.dir,'started-1.json'),JSON.stringify({request_id:f.request.request_id,provider:f.bound.binding.provider}));
  const observation: OarObservationSnapshot = { protocol: OAR_OBSERVATION_PROTOCOL, request_id:f.request.request_id, round:1,
    host:{pid:f.bound.binding.provider.pid,identity:f.bound.binding.provider.identity},session_id:f.native.native_session_id,input_id:f.request.request_id,
    seq:1,status:'idle',phase:null,since_seq:null,last_event_at:null,outcome:null,failure:null,control:null,rejection:null,actual_model:null };
  recordPrePromptInboxAccepted({...consume,consumed_at,observation});
  expect(commitPrePromptInbox({source:f.bound.source,request:f.request})).toEqual({status:'pending'});
  observation.control='accepted';observation.seq=2;
  writeFileSync(join(f.bound.dir,oarObservationFile(1)),JSON.stringify(observation));
  recordPrePromptInboxAccepted({...consume,consumed_at,observation});
  // Crash after host receipt but before owner ledger commit leaves messages pending.
  expect(readTaskMessageDelivery(receiptInput).receipt).toBeNull();
  expect(commitPrePromptInbox({source:f.bound.source,request:f.request})).toEqual({status:'committed'});
  const receipt=readTaskMessageDelivery(receiptInput).receipt!;
  expect(receipt.delivery_channel).toBe('controlled_request');expect(receipt.delivery_ref).toContain(f.request.request_id);
  expect(commitPrePromptInbox({source:f.bound.source,request:f.request})).toEqual({status:'committed'});
  expect(readTaskMessageDelivery(receiptInput).receipt).toEqual(receipt);
  expect(() => consumePrePromptInbox({...consume,request:{...f.request,request_id:randomUUID()}})).toThrow();
  expect(() => consumePrePromptInbox({...consume,native_session_id:'foreign-native'})).toThrow();
  expect(() => consumePrePromptInbox({...consume,host:host === 'pi' ? 'codex' : 'pi'})).toThrow('pre_prompt_inbox_native_mismatch');
  expect(() => consumePrePromptInbox({...consume,now:Date.now()+60_001})).toThrow();
  expect(() => commitPrePromptInbox({source:f.bound.source,request:{...f.request,request_id:randomUUID()}})).toThrow();
  f.bound.revoke();
  expect(() => consumePrePromptInbox(consume)).toThrow();
  expect(commitPrePromptInbox({source:f.bound.source,request:f.request})).toEqual({status:'committed'});
});
test('historical review label explicitly refuses automatic inbox without renaming its session', async () => {
  const f = await fixture(), native = bindNativeTaskSession(f.input);
  const request = { ...requestFor(f, native.session_binding_sha256), task: 'review-historical' };
  request.pre_prompt_inbox = preparePrePromptInbox({ source: f.bound.source, request });
  expect(request.pre_prompt_inbox).toEqual({ status: 'unsupported', reason: 'historical_task_label' });
  expect(consumePrePromptInbox({ request, requestDirectory: f.bound.dir, native_session_id: native.native_session_id, host: 'codex' })).toContain('historical session');
});

import { seedReviewAdmissionFixture } from '../helpers/review-admission-fixture';
import { observeTaskSessionAdmission } from '../../src/effects/terminal/task-session-admission';
import { nextSessionRound } from '../../src/effects/terminal/task-session-io';
function publishAccepted(f: Awaited<ReturnType<typeof fixture>>, request: TaskRequest, nativeSessionId: string) {
  writeFileSync(join(f.bound.dir,`request-${request.round}.json`),JSON.stringify(request));
  writeFileSync(join(f.bound.dir,`started-${request.round}.json`),JSON.stringify({request_id:request.request_id,provider:f.bound.binding.provider}));
  const observation: OarObservationSnapshot = { protocol: OAR_OBSERVATION_PROTOCOL, request_id:request.request_id, round:request.round,
    host:{pid:f.bound.binding.provider.pid,identity:f.bound.binding.provider.identity},session_id:nativeSessionId,input_id:request.request_id,
    seq:2,status:'idle',phase:null,since_seq:null,last_event_at:null,outcome:null,failure:null,control:'accepted',rejection:null,actual_model:null };
  writeFileSync(join(f.bound.dir,oarObservationFile(request.round)),JSON.stringify(observation));
  recordPrePromptInboxAccepted({ request,requestDirectory:f.bound.dir,native_session_id:nativeSessionId,host:'codex',consumed_at:Date.now(),observation });
}
for (const hasMessage of [false, true]) {
  test(`settled ${hasMessage ? 'nonempty' : 'empty'} round survives same-campaign reapproval without resetting the request budget`, async () => {
    const f = hasMessage ? await inboxFixture() : await (async () => {
      const base = await fixture(), native = bindNativeTaskSession(base.input);
      return {...base,native,request:requestFor(base,native.session_binding_sha256)};
    })();
    f.request.pre_prompt_inbox=preparePrePromptInbox({source:f.bound.source,request:f.request});
    publishAccepted(f,f.request,f.native.native_session_id);
    expect(commitPrePromptInbox({source:f.bound.source,request:f.request})).toEqual({status:'committed'});
    const priorBytes=readFileSync(join(f.bound.dir,'request-1.json'),'utf8');
    const reapproved=seedReviewAdmissionFixture(f.root,f.bound.source.authority.source.authorityHome!,{repositoryId:'123456',issueId:'987654'});
    expect(reapproved.grant).not.toBe(f.bound.source.authority.source.expectedGrantSha256);
    const source={...f.bound.source,authority:{...f.bound.source.authority,source:reapproved.source}};
    // Coordinator reconciliation observes exact settled receipts; it does not execute old authority again.
    expect(commitPrePromptInbox({source,request:f.request})).toEqual({status:'committed'});
    expect(readFileSync(join(f.bound.dir,'request-1.json'),'utf8')).toBe(priorBytes);
    const round=nextSessionRound<TaskRequest>(f.bound.dir,f.bound.binding.max_requests,'next-subject',()=>'', 'started');
    expect(round).toBe(2);
    const admission=observeTaskSessionAdmission(f.root,f.bound.binding,f.bound.binding.runtime,source.authority);
    expect(admission.approval.grant_sha256).toBe(reapproved.grant);
    const second: TaskRequest={...requestFor(f,f.native.session_binding_sha256),round,task_admission:admission};
    second.pre_prompt_inbox=preparePrePromptInbox({source,request:second});
    expect(second.pre_prompt_inbox.status).toBe('bound');
    expect(()=>nextSessionRound<TaskRequest>(f.bound.dir,1,'next-subject',()=>'', 'started')).toThrow('task_agent_round_budget_exhausted');
  });
}
test('unfinished accepted delivery cannot recover under replacement approval', async () => {
  const f=await inboxFixture();
  f.request.pre_prompt_inbox=preparePrePromptInbox({source:f.bound.source,request:f.request});
  publishAccepted(f,f.request,f.native.native_session_id);
  const reapproved=seedReviewAdmissionFixture(f.root,f.bound.source.authority.source.authorityHome!,{repositoryId:'123456',issueId:'987654'});
  const source={...f.bound.source,authority:{...f.bound.source.authority,source:reapproved.source}};
  expect(()=>commitPrePromptInbox({source,request:f.request})).toThrow();
});
