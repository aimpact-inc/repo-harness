import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { mockOfflineHerdr, writeOfflineTaskAgent } from '../helpers/engineer-runtime-fixture';
import { commitAll, initGitRepo, run, tmpWorkspaceIn } from '../helpers/repo-fixture';
import { cancelTaskAgent, cleanupTaskWorktree } from '../../src/effects/terminal/runtime-closeout';
import { releaseClosedWorktreeMarker, removeExactWorktree } from '../../src/effects/state/coordination-worktree-topology';
import { writeControlledWorktreeProcessesConfig } from '../helpers/controlled-worktree-processes';
import { taskSessionDirectory } from '../../src/effects/terminal/task-session-record';
import { processIdentity } from '../../src/effects/terminal/task-session-io';
import { HerdrCoreError } from '../../src/effects/terminal/herdr-core';

const roots: string[] = [];
const restores: Array<() => void> = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>(resolve => child.once('exit', () => resolve()));
    }
  }
  for (const restore of restores.splice(0).reverse()) restore();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(branch = 'codex/owner', stubborn = false) {
  const base = tmpWorkspaceIn('/tmp', 'mn'); roots.push(base);
  const root = join(base, 'repo'), home = join(base, 'home'), checkout = join(base, 'repo-wt-owner');
  mkdirSync(root); mkdirSync(home); initGitRepo(root);
  writeControlledWorktreeProcessesConfig(root);
  writeFileSync(join(root, '.gitignore'), '.ai/\n.env\n');
  writeFileSync(join(root, 'file'), 'base'); commitAll(root, 'base');
  expect(run('git', ['worktree', 'add', '-b', branch, checkout], root).status).toBe(0);
  writeFileSync(join(checkout, 'file'), 'merged'); commitAll(checkout, 'owner change');
  expect(run('git', ['merge', '--ff-only', branch], root).status).toBe(0);
  const merge = run('git', ['rev-parse', 'HEAD'], root).stdout.trim();
  expect(run('git', ['update-ref', 'refs/remotes/origin/main', merge], root).status).toBe(0);
  const spec = { task: 'owner-task', role: 'worker', harness_kind: 'codex',
    endpoint: { socket: join(base, 'hc.sock'), home }, args: [], max_requests: 1 };
  const program = stubborn
    ? `const {spawn}=require('child_process'); const child=spawn(process.execPath,['-e',"process.on('SIGHUP',()=>{});process.on('SIGTERM',()=>{}); process.send('ready'); setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc']}); child.once('message',()=>{child.disconnect(); process.stdout.write(String(child.pid));}); setInterval(()=>{},1000)`
    : 'process.stdout.write("ready"); setInterval(() => {}, 1000)';
  const provider = spawn(process.execPath, ['-e', program], {
    detached: true, env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(provider);
  const ready = await new Promise<string>((resolve, reject) => {
    provider.stdout!.once('data', data => resolve(String(data))); provider.once('error', reject);
  });
  const survivor = stubborn ? { pid: Number(ready), identity: processIdentity(Number(ready)) } : null;
  const offline = mockOfflineHerdr(checkout, spec, provider.pid!);
  restores.push(() => offline.transport.mockRestore());
  const exited = () => provider.exitCode !== null || provider.signalCode !== null;
  const exit = async () => {
    if (exited()) return;
    provider.kill('SIGTERM');
    await new Promise<void>(resolve => provider.once('exit', () => resolve()));
  };
  let mode = 'live';
  const getTerminal = offline.spies.hcGet.getMockImplementation()!;
  offline.spies.hcGet.mockImplementation((address, options) => {
    if (address === offline.address && mode === 'gone') throw new HerdrCoreError('hc', 'failed', 3, 'not_found');
    return getTerminal(address, options);
  });
  // hc kill ends the program group; the terminal stays listed as finished until hc rm.
  offline.spies.hcKill.mockImplementation(() => { provider.kill('SIGTERM'); return { ...offline.terminal()!, state: 'finished', foreground: null, reason: 'killed' }; });
  offline.spies.hcRm.mockImplementation(address => { mode = 'gone'; return address; });
  const binding = await writeOfflineTaskAgent(checkout, spec, undefined, { providerPid: provider.pid! });
  mkdirSync(join(checkout, '.ai/harness'), { recursive: true });
  writeFileSync(join(checkout, '.ai/harness/active-worktree'), checkout + '\n');
  const mergeProof = { merge_sha: merge, branch };
  return { root, checkout, binding, mergeProof, spies: offline.spies, survivor,
    /** The owner program exited and its terminal was removed. */
    async ownerGone() { await exit(); mode = 'gone'; },
    remove: (closeoutProcesses?: () => null) => removeExactWorktree(root, { worktree: checkout, branch: mergeProof.branch, head_sha: merge,
      target_ref: 'main', target_oid: merge, merge_commit_sha: merge }, { closeout: true, closeoutProcesses }),
  };
}

test('cleanup ends the live owner terminal before closeout and exact public removal of a feat branch', async () => {
  const f = await fixture('feat/owner');
  expect(await cleanupTaskWorktree(f.root, f.checkout, false, undefined, releaseClosedWorktreeMarker)).toEqual({ status: 'closed', pids: [] });
  expect(existsSync(join(f.checkout, '.ai/harness/active-worktree'))).toBe(false);
  // Board-style closeout still requires a known inventory from its observer.
  expect(() => f.remove(() => null)).toThrow('process_unknown');
  expect(existsSync(f.checkout)).toBe(true);
  expect([f.spies.hcKill.mock.calls.map(call => call[0]), f.spies.hcRm.mock.calls.map(call => call[0])]).toEqual([[f.binding.terminal_id], [f.binding.terminal_id]]);
  const cli = join(import.meta.dir, '../../src/cli/index.ts');
  for (const args of [['worktrees','notify-merged'], ['worktrees','runtime','notify-merged']]) {
    const retired=run(process.execPath,[cli,...args],f.root);
    expect(retired.status).not.toBe(0);
    expect(retired.stderr).toMatch(/unknown (?:command|worktree runtime action)/u);
    expect(existsSync(f.checkout)).toBe(true);
  }
  const removal = run(process.execPath, [cli, 'worktrees', 'runtime', 'remove-exact',
    '--repo', f.root, '--worktree', f.checkout, '--branch', f.mergeProof.branch, '--head', f.mergeProof.merge_sha,
    '--target', 'main', '--target-oid', f.mergeProof.merge_sha, '--merge', f.mergeProof.merge_sha], f.root);
  expect(removal.status).toBe(0);
  expect(f.spies.hcSend.mock.calls).toHaveLength(0);
  expect(existsSync(f.checkout)).toBe(false);
  expect(run('git', ['show-ref', '--verify', '--quiet', 'refs/heads/feat/owner'], f.root).status).not.toBe(0);
});

test.skipIf(process.platform === 'win32')('Core-only closeout reports a stubborn survivor, preserves its worktree marker and never repeats a kill', async () => {
  const f = await fixture('feat/owner', true);
  const survivor = f.survivor!;
  // The mock represents Herdr Core ending the terminal leader, not the
  // detached/ignoring-hangup child. Real group observation is still used.
  const marker = join(f.checkout, '.ai/harness/active-worktree');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await cleanupTaskWorktree(f.root, f.checkout, false, undefined, releaseClosedWorktreeMarker)).toEqual({
        status: 'cleanup_pending', pids: [survivor.pid], reason: 'provider_group_alive',
      });
      expect(processIdentity(survivor.pid)).toBe(survivor.identity);
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(f.checkout)).toBe(true);
    }
    expect(f.spies.hcKill.mock.calls).toHaveLength(1);
    expect(f.spies.hcRm.mock.calls).toHaveLength(1);
  } finally {
    // Dispose only the exact synthetic child created by this test.
    if (processIdentity(survivor.pid) === survivor.identity) process.kill(survivor.pid, 'SIGKILL');
  }
});

test.each(['binding', 'intent', 'provider-created', 'unbound intent'])('retired terminal %s refuses cleanup without touching live ownership or records', async part => {
  const f = await fixture();
  const dir = taskSessionDirectory(f.root, f.binding.task, f.binding.role);
  const name = part === 'unbound intent' ? 'intent' : part;
  const path = join(dir, name + '.json');
  const old = { ...JSON.parse(readFileSync(path, 'utf8')), runtime: 'terminal' };
  writeFileSync(path, JSON.stringify(old));
  if (part === 'unbound intent') rmSync(join(dir, 'binding.json'));
  const bytes = readFileSync(path, 'utf8');
  const marker = join(f.checkout, '.ai/harness/active-worktree');
  await expect(cancelTaskAgent(f.root, f.binding.task, f.binding.role)).rejects.toThrow('task_agent_terminal_record_retired');
  await expect(cleanupTaskWorktree(f.root, f.checkout)).rejects.toThrow('task_agent_terminal_record_retired');
  expect(readFileSync(path, 'utf8')).toBe(bytes);
  expect(existsSync(join(dir, 'close-intent.json'))).toBe(false);
  expect(existsSync(join(dir, 'closed.json'))).toBe(false);
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(f.checkout)).toBe(true);
  expect(processIdentity(f.binding.provider.pid)).toBe(f.binding.provider.identity);
  expect(f.spies.hcKill.mock.calls).toHaveLength(0);
  expect(f.spies.hcRm.mock.calls).toHaveLength(0);
});

test('owner closeout retains ignored local data and succeeds after the file is cleared', async () => {
  const f = await fixture(); await f.ownerGone();
  const local = join(f.checkout, '.env');
  writeFileSync(local, 'ignored fixture data');
  expect(await cleanupTaskWorktree(f.root, f.checkout, false, undefined, releaseClosedWorktreeMarker)).toEqual({ status: 'closed', pids: [] });
  expect(f.remove).toThrow('ignored worktree data: ".env"');
  expect(readFileSync(local, 'utf8')).toBe('ignored fixture data');
  expect(readFileSync(join(f.checkout, '.ai/harness/active-worktree'), 'utf8').trim()).toBe(f.checkout);
  expect(run('git', ['show-ref', '--verify', '--quiet', 'refs/heads/codex/owner'], f.root).status).toBe(0);
  rmSync(local);
  f.remove();
  expect(f.spies.hcSend.mock.calls).toHaveLength(0);
  expect(existsSync(f.checkout)).toBe(false);
  expect(run('git', ['show-ref', '--verify', '--quiet', 'refs/heads/codex/owner'], f.root).status).not.toBe(0);
  expect(run('git', ['worktree', 'list', '--porcelain'], f.root).stdout).not.toContain(f.checkout);
});

test('owner closeout retains tracked changes, untracked content, unmerged commits and locks', async () => {
  const f = await fixture();
  await f.ownerGone();
  expect(await cleanupTaskWorktree(f.root, f.checkout)).toEqual({ status: 'closed', pids: [] });
  writeFileSync(join(f.checkout, 'file'), 'unfinished');
  expect(f.remove).toThrow('dirty');
  writeFileSync(join(f.checkout, 'file'), 'merged');
  writeFileSync(join(f.checkout, 'untracked'), 'keep');
  expect(f.remove).toThrow('dirty');
  rmSync(join(f.checkout, 'untracked'));
  expect(run('git', ['worktree', 'lock', f.checkout], f.root).status).toBe(0);
  expect(f.remove).toThrow('locked');
  expect(run('git', ['worktree', 'unlock', f.checkout], f.root).status).toBe(0);
  writeFileSync(join(f.checkout, 'file'), 'new commit'); commitAll(f.checkout, 'after merge');
  expect(f.remove).toThrow();
  expect(existsSync(f.checkout)).toBe(true);
});
