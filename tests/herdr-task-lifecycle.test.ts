import { expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { copyHelpers } from './helpers/helper-script-fixture';
import { writeOfflineTaskAgent } from './helpers/engineer-runtime-fixture';
import { taskRepository } from '../src/effects/git/task-repository';
import { taskSessionKey } from '../src/effects/git/repository-identity';
import { RH_LABEL, RH_NOTIFY_LABELS, RH_ROLE } from '../src/effects/terminal/herdr-labels';
import { processProofAlive } from '../src/effects/terminal/task-session-record';
import { processIdentity } from '../src/effects/terminal/task-session-io';

// This file owns the feasibility boundary, not model judgment. Each test runs
// its own hc core under a private HOME, XDG tree and task-proof session.
// No default core, user agent or model endpoint is touched.
function requireFixtureSession(session: string) {
  if (!/^task-proof-[0-9a-f]{16}$/.test(session)) throw new Error('disposable_herdr_session_required');
}
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args[0]}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}
async function until(observe: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (observe()) return;
    await Bun.sleep(50);
  }
  throw new Error('fixture_observation_deadline');
}
function live(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
interface FixtureCore {
  fixture: string; env: NodeJS.ProcessEnv; endpoint: { socket: string };
  hc: (args: string[]) => string; gone: (address: string) => boolean; parent: (cwd: string) => Promise<string>;
}
/** Runs body against a private hc core. Any hc call starts a core when none runs, so the stop is the last hc call. */
async function withCore(prefix: string, body: (core: FixtureCore) => Promise<void>, extraEnv: NodeJS.ProcessEnv = {}) {
  const fixture = realpathSync(mkdtempSync(`/tmp/${prefix}-`));
  const session = `task-proof-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  requireFixtureSession(session);
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv, HC_SESSION: session, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_SCOPE', 'HC_SOCKET']) delete env[key];
  for (const [key, name] of [['HOME', 'h'], ['XDG_CONFIG_HOME', 'c'], ['XDG_STATE_HOME', 's'], ['XDG_RUNTIME_DIR', 'r'], ['TMPDIR', 't']]) {
    env[key!] = join(fixture, name!); mkdirSync(env[key!]!);
  }
  const hc = (args: string[]) => { requireFixtureSession(session); return run('hc', args, fixture, env); };
  const gone = (address: string) => { requireFixtureSession(session); return spawnSync('hc', ['get', '--json', address], { env }).status === 3; };
  const parent = async (cwd: string) => {
    const address = JSON.parse(hc(['run', '--json', '--bg', '--cwd', cwd, '--', '/bin/sleep', '600'])).address as string;
    await until(() => !!JSON.parse(hc(['get', '--json', address])).foreground);
    return address;
  };
  let started = false;
  try {
    hc(['server', 'start', '--json']); started = true;
    const endpoint = { socket: join(env.XDG_RUNTIME_DIR!, 'herdr-core', `${session}.sock`) };
    if (!existsSync(endpoint.socket)) throw new Error('fixture_core_socket_missing');
    await body({ fixture, env, endpoint, hc, gone, parent });
  } finally {
    try { if (started) hc(['server', 'stop', '--json']); } // Ends the programs of this core.
    finally { rmSync(fixture, { recursive: true, force: true }); }
  }
}

test('fixture control rejects default and non-disposable sessions before a CLI can run', () => {
  for (const session of ['default', '', 'review-owned', 'task-proof-invalid']) {
    expect(() => requireFixtureSession(session)).toThrow('disposable_herdr_session_required');
  }
  requireFixtureSession(`task-proof-${randomUUID().replaceAll("-", "").slice(0, 16)}`);
});


test('workspace registration records the hc endpoint through the Bash consumer and refuses classic records', () => withCore('tr', async ({ fixture, env, endpoint }) => {
  const api = { ...await import('../src/effects/terminal/runtime-closeout'), ...await import('../src/effects/terminal/task-session-record'), ...await import('../src/effects/terminal/task-session-io') };
  run('git', ['init', '-q', '-b', 'main'], fixture, env);
  run('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', 'base'], fixture, env);
  run('git', ['remote', 'add', 'origin', fixture], fixture, env); run('git', ['fetch', '-q', 'origin'], fixture, env); run('git', ['branch', '-q', '--set-upstream-to=origin/main', 'main'], fixture, env); // start bases on the upstream
  const checkout = join(fixture, 'recover'); run('git', ['worktree', 'add', '-qb', 'codex/recover', checkout], fixture, env);
  expect(await api.cleanupTaskWorktree(fixture, checkout)).toEqual({ status: 'not_registered', pids: [] });
  const first = await api.registerTaskWorktree(checkout, endpoint);
  expect(first).toEqual({ protocol: 2, repository: taskRepository(checkout), endpoint });
  expect(await api.registerTaskWorktree(checkout, endpoint)).toEqual(first);
  await expect(api.registerTaskWorktree(checkout, { socket: join(fixture, 'other.sock') })).rejects.toThrow('task_agent_workspace_endpoint_changed');
  expect((await api.cleanupTaskWorktree(fixture, checkout)).status).toBe('closed');
  // A closed incarnation moves to history; the next registration writes a new one.
  expect(await api.registerTaskWorktree(checkout, endpoint)).toEqual(first);
  expect(readdirSync(join(api.workspaceDirectory(taskRepository(checkout)), 'history'))).toHaveLength(1);
  expect((await api.cleanupTaskWorktree(fixture, checkout)).status).toBe('closed');

  copyHelpers(fixture);
  const shim = join(fixture, 'shim'); mkdirSync(shim);
  writeFileSync(join(shim, 'gh'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ number: 123, title: 'Recover fixture', state: 'OPEN', url: 'https://github.com/example/repo/issues/123' })}'\n`); chmodSync(join(shim, 'gh'), 0o755);
  const endpointFile = join(fixture, 'endpoint.json'), target = join(fixture, 'bash-checkout');
  const start = (address: object) => {
    writeFileSync(endpointFile, JSON.stringify(address));
    return spawnSync('bash', [join(fixture, 'scripts/contract-worktree.sh'), 'start', '--issue', '123', '--path', target, '--herdr-endpoint', endpointFile],
      { cwd: fixture, env: { ...env, PATH: shim + ':' + env.PATH, REPO_HARNESS_TARGET_REPO_ROOT: fixture }, encoding: 'utf8', timeout: 20000 });
  };
  // A failed registration preserves the checkout; the same start then registers it.
  // An address file that still names a parent terminal is a retired classic shape.
  const failed = start({ endpoint, parent_terminal: 't99' });
  expect(failed.status).toBe(1); expect(existsSync(target)).toBe(true);
  expect(failed.stderr + failed.stdout).toContain('task_agent_classic_herdr_record_retired');
  expect(existsSync(join(api.workspaceDirectory(taskRepository(target)), 'binding.json'))).toBe(false);
  const retried = start({ endpoint });
  if (retried.status !== 0) throw new Error(retried.stderr + retried.stdout);
  expect(api.readSessionArtifact(join(api.workspaceDirectory(taskRepository(target)), 'binding.json'))).toEqual({ protocol: 2, repository: taskRepository(target), endpoint });
  expect(existsSync(join(fixture, '.ai/harness/worktrees/123-recover-fixture.json'))).toBe(true);
  expect((await api.cleanupTaskWorktree(fixture, target)).status).toBe('closed');

  // #1476: classic Herdr records fail closed. They come last: any classic intent stops worktree cleanup.
  const retired = /task_agent_classic_herdr_record_retired: .+ start the session again/;
  const classicCheckout = join(fixture, 'classic'); run('git', ['worktree', 'add', '-qb', 'codex/classic', classicCheckout], fixture, env);
  const classicWorkspace = api.workspaceDirectory(taskRepository(classicCheckout)); mkdirSync(classicWorkspace, { recursive: true });
  writeFileSync(join(classicWorkspace, 'binding.json'), JSON.stringify({ protocol: 1, workspace_id: 'w1', endpoint: { session: 'task-proof-0000000000000000' } }));
  await expect(api.registerTaskWorktree(classicCheckout, endpoint)).rejects.toThrow(retired);
  const classicSpec = { task: 'classic-task', role: 'reviewer', harness_kind: 'codex', endpoint, args: [], max_requests: 1 };
  const sessionDir = api.taskSessionDirectory(fixture, classicSpec.task, classicSpec.role); mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'intent.json'), JSON.stringify({ protocol: 2, runtime: 'herdr', intent_id: randomUUID(), spec: classicSpec }));
  writeFileSync(join(sessionDir, 'binding.json'), JSON.stringify({ protocol: 2, runtime: 'herdr', repository_id: taskRepository(fixture).repository_id, execution_root: fixture,
    task: classicSpec.task, role: classicSpec.role, harness_kind: 'codex', endpoint: { session: 'task-proof-0000000000000000' }, workspace_id: 'w1', pane_id: 'w1:p2', agent_name: 'reviewer', max_requests: 1 }));
  expect(() => api.readTaskAgent(fixture, classicSpec.task, classicSpec.role)).toThrow(retired);
  await expect(api.closeTaskAgent(fixture, classicSpec.task, classicSpec.role)).rejects.toThrow(retired);
}), 60_000);


test('closing task sessions keeps identity, pending-request and process-group closeout coverage', () => withCore('tc', async ({ fixture, env, endpoint, hc, gone, parent: parentTerminal }) => {
  const api = { ...await import('../src/effects/terminal/runtime-closeout'), ...await import('../src/effects/terminal/task-session-record'), ...await import('../src/effects/terminal/task-session-io') };
  run('git', ['init', '-q', '-b', 'main'], fixture, env);
  run('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', 'base'], fixture, env);
  writeFileSync(join(fixture, '.git/info/exclude'), '.ai/harness/runs/\n');
  const stubbornFile = join(fixture, 'stubborn.mjs');
  writeFileSync(stubbornFile, "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});process.send?.('ready');setInterval(()=>{},1000);");
  const execCommand = `trap '' HUP; trap 'exec ${process.execPath} "${stubbornFile}"' TERM; printf ready > "$1"; while :; do sleep 0.2; done`;
  const providerPath = join(fixture, 'provider.mjs');
  writeFileSync(providerPath, `
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const [role, fixture] = process.argv.slice(2);
const ready = fixture + '/' + role + '.ready';
const stubbornCode = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});process.send?.('ready');setInterval(()=>{},1000)";
const stubborn = ['-e', stubbornCode];
if (role === 'grouped') {
  const child=spawn(process.execPath, stubborn, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  writeFileSync(ready + '.child', String(child.pid));
  await new Promise(resolve => child.once('message', resolve));
  child.disconnect();
}
if (role === 'exec-member') writeFileSync(ready + '.child', String(spawn('/bin/sh', ['-c', ${JSON.stringify(execCommand)}, 'fixture', ready + '.trap'], { stdio: 'ignore' }).pid));
if (role === 'late-child') process.on('SIGHUP', () => {
  const child = spawn(process.execPath, stubborn, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  writeFileSync(ready + '.child', String(child.pid));
  child.once('message', () => process.exit(0));
});
writeFileSync(ready, JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`);
  const spec = { task: 'owned-task', role: 'reviewer', harness_kind: 'codex', endpoint, args: [], max_requests: 1 };
  const startAgent = async (role: string, root = fixture) => {
    const intentId = randomUUID();
    const terminalName = `task-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const labels: Record<string, string> = {
      [RH_LABEL.role]: RH_ROLE.taskSession,
      [RH_LABEL.task]: taskSessionKey(taskRepository(root).repository_id, spec.task, role),
      [RH_LABEL.request]: intentId,
      [RH_LABEL.harness]: spec.harness_kind,
      ...RH_NOTIFY_LABELS,
    };
    const args = ['run', '--json', '--bg', '--no-parent', '--name', terminalName, '--cwd', root];
    for (const [key, value] of Object.entries(labels)) args.push('--label', `${key}=${value}`);
    args.push('--', process.execPath, providerPath, role, fixture);
    const terminalId = JSON.parse(hc(args)).address as string;
    await until(() => existsSync(join(fixture, `${role}.ready`)));
    await until(() => {
      try { return JSON.parse(hc(['get', '--json', terminalId])).pid !== null; } catch { return false; }
    });
    const pid = JSON.parse(hc(['get', '--json', terminalId])).pid as number;
    const binding = await writeOfflineTaskAgent(root, { ...spec, role }, undefined, { intentId, terminalId, terminalName, providerPid: pid });
    return { role, root, dir: api.taskSessionDirectory(root, spec.task, role), binding, terminalId, terminalName, pid, intentId };
  };
  let terminalHostPid = 0;
  try {
    const parent = await parentTerminal(fixture);
    const parentPid = JSON.parse(hc(['get', '--json', parent])).pid as number;
    const base = await startAgent('reviewer');
    const bindingPath = join(base.dir, 'binding.json');
    const records = ['binding.json', 'provider-created.json', 'terminal-created.json'].map(name => [join(base.dir, name), readFileSync(join(base.dir, name), 'utf8')] as const);
    const restore = () => { for (const [path, text] of records) writeFileSync(path, text); };

    // An attached binding or provider is refused before any close side effect; the process stays alive.
    for (const attached of [
      { ...base.binding, ownership: { disposition: 'attached' as const } },
      { ...base.binding, provider: { ...base.binding.provider, ownership: { disposition: 'attached' as const } } },
    ]) {
      api.writeSessionArtifact(bindingPath, attached, false);
      await expect(api.closeTaskAgent(fixture, spec.task, base.role)).rejects.toThrow('attached_object_not_closeable');
      expect([live(base.pid), existsSync(join(base.dir, 'close-intent.json'))]).toEqual([true, false]);
    }
    restore();

    // A record that disagrees with hc on identity, terminal or request label closes nothing.
    const otherProvider = { ...base.binding.provider, pid: parentPid, identity: processIdentity(parentPid) };
    const otherName = `task-${'0'.repeat(20)}`;
    const tampers: readonly [() => void, string][] = [
      [() => api.writeSessionArtifact(bindingPath, { ...base.binding, provider: { ...base.binding.provider, identity: base.binding.provider.identity + ' replaced' } }, false), 'process_identity_lost'],
      [() => api.writeSessionArtifact(bindingPath, { ...base.binding, terminal_id: parent }, false), 'terminal_identity_lost'],
      [() => { for (const name of ['binding.json', 'provider-created.json']) api.writeSessionArtifact(join(base.dir, name), { ...base.binding, provider: otherProvider }, false); }, 'terminal_identity_lost'],
      [() => {
        api.writeSessionArtifact(bindingPath, { ...base.binding, terminal_name: otherName }, false);
        api.writeSessionArtifact(join(base.dir, 'terminal-created.json'), { intent_id: base.intentId, terminal_id: base.terminalId, terminal_name: otherName }, false);
      }, 'terminal_identity_lost'],
      [() => { hc(['label', '--json', '--', base.terminalId, `${RH_LABEL.request}=replaced`]); }, 'terminal_identity_lost'],
    ];
    for (const [tamper, refusal] of tampers) {
      tamper();
      await expect(api.closeTaskAgent(fixture, spec.task, base.role)).rejects.toThrow(refusal);
      expect([live(base.pid), live(parentPid), existsSync(join(base.dir, 'close-intent.json'))]).toEqual([true, true, false]);
      restore();
    }
    hc(['label', '--json', '--', base.terminalId, `${RH_LABEL.request}=${base.intentId}`]);
    // Herdr.app labels a terminal that it shows; identity reads only the repo-harness keys, so the close below succeeds.
    hc(['label', '--json', '--', base.terminalId, 'herdr.space=s1']);
    expect(await api.closeTaskAgent(fixture, spec.task, base.role)).toEqual({ status: 'closed', pids: [] });
    expect([live(base.pid), gone(base.terminalId), live(parentPid)]).toEqual([false, true, true]);
    expect(JSON.parse(hc(['get', '--json', parent])).state).toBe('live');

    // A pending request refuses close; cancel is the explicit path.
    const pending = await startAgent('pending-role');
    const outbox = api.requestOutbox(pending.binding, pending.dir);
    mkdirSync(outbox, { recursive: true });
    const request = {
      protocol: 2 as const, task: spec.task, role: 'pending-role', round: 1, request_id: randomUUID(),
      context_ref: join(outbox, 'context-1.txt'), source_ref: 'fixture-source', context_sha256: `sha256:${'1'.repeat(64)}`,
      result_ref: join(outbox, 'result-1.json'), result_contract: { required_fields: ['value'], atomic_write: 'temp_rename' as const },
    };
    api.writeSessionArtifact(join(pending.dir, 'request-1.json'), request);
    expect(api.readTaskRequestResult(fixture, pending.dir, request)).toBeNull();
    await expect(api.closeTaskAgent(fixture, spec.task, 'pending-role')).rejects.toThrow('pending_request');
    expect(existsSync(join(pending.dir, 'close-intent.json'))).toBe(false);
    expect(await api.cancelTaskAgent(fixture, spec.task, 'pending-role')).toEqual({ status: 'closed', pids: [] });
    expect([live(pending.pid), gone(pending.terminalId)]).toEqual([false, true]);

    // No binding but terminal-created.json: mismatched start labels refuse removal; restored labels close it.
    const unbound = await startAgent('ambiguous-role');
    rmSync(join(unbound.dir, 'binding.json'));
    rmSync(join(unbound.dir, 'provider-created.json'));
    hc(['label', '--json', '--', unbound.terminalId, `${RH_LABEL.request}=another-start`]);
    await expect(api.closeTaskAgent(fixture, spec.task, 'ambiguous-role')).rejects.toThrow('terminal_identity_lost');
    expect([gone(unbound.terminalId), live(unbound.pid)]).toEqual([false, true]);
    const unboundIntent = api.readSessionArtifact<{ intent_id: string }>(join(unbound.dir, 'intent.json'));
    hc(['label', '--json', '--', unbound.terminalId, `${RH_LABEL.request}=${unboundIntent.intent_id}`]);
    expect(await api.closeTaskAgent(fixture, spec.task, 'ambiguous-role')).toEqual({ status: 'closed', pids: [] });
    expect([live(unbound.pid), gone(unbound.terminalId)]).toEqual([false, true]);

    // A lost receipt with an exited program: cancel removes the finished terminal found by its labels.
    const lost = await startAgent('lost-receipt');
    for (const name of ['binding.json', 'provider-created.json', 'terminal-created.json']) rmSync(join(lost.dir, name));
    process.kill(lost.pid, 'SIGKILL');
    await until(() => JSON.parse(hc(['get', '--json', lost.terminalId])).state === 'finished');
    expect(await api.cancelTaskAgent(fixture, spec.task, 'lost-receipt')).toEqual({ status: 'closed', pids: [] });
    const lostIntent = api.readSessionArtifact<{ intent_id: string }>(join(lost.dir, 'intent.json'));
    expect(JSON.parse(hc(['ls', '--json', '--all', '--label', `${RH_LABEL.request}=${lostIntent.intent_id}`])).terminals).toEqual([]);

    // Core 0.1.23 deliberately spares a POSIX child that ignores hangup.
    // RH may observe that survivor but never signals its process group.
    // A task cannot release its closeout marker until the survivor is gone.
    const grouped = await startAgent('grouped');
    const groupedChild = Number(readFileSync(join(fixture, 'grouped.ready.child'), 'utf8'));
    expect(run('ps', ['-p', String(groupedChild), '-o', 'pgid='], fixture, env)).toBe(String(grouped.pid));
    let releases = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await api.closeTaskAgent(fixture, spec.task, 'grouped', () => { releases++; })).toEqual({ status: 'cleanup_pending', pids: [groupedChild], reason: 'provider_group_alive' });
      expect([live(grouped.pid), live(groupedChild), gone(grouped.terminalId), existsSync(join(grouped.dir, 'closed.json')), releases]).toEqual([false, true, true, false, 0]);
    }
    // Only the isolated fixture owner disposes its synthetic stubborn child.
    process.kill(groupedChild, 'SIGKILL');
    await until(() => {
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(groupedChild)], { encoding: 'utf8' }).stdout.trim();
      return state === '' || state.startsWith('Z');
    });
    expect(await api.closeTaskAgent(fixture, spec.task, 'grouped', () => { releases++; })).toEqual({ status: 'closed', pids: [] });
    expect(releases).toBe(1);
    const execMember = await startAgent('exec-member');
    const execChild = Number(readFileSync(join(fixture, 'exec-member.ready.child'), 'utf8'));
    await until(() => existsSync(join(fixture, 'exec-member.ready.trap')));
    const remaining = await api.cancelTaskAgent(fixture, spec.task, 'exec-member');
    expect(remaining).toMatchObject({ status: 'cleanup_pending', reason: 'provider_group_alive' });
    expect(remaining.pids).toContain(execChild);
    expect(live(execChild)).toBe(true);
    expect(existsSync(join(execMember.dir, 'closed.json'))).toBe(false);
    // A child born on hangup outlives the leader; cleanup reports it and sends no signal.
    const late = await startAgent('late-child');
    const lateResult = await api.cancelTaskAgent(fixture, spec.task, 'late-child');
    const latePid = Number(readFileSync(join(fixture, 'late-child.ready.child'), 'utf8'));
    expect(latePid).toBeGreaterThan(0);
    expect(live(latePid)).toBe(true);
    expect(lateResult).toEqual({ status: 'cleanup_pending', pids: [latePid], reason: 'provider_group_alive' });
    process.kill(latePid, 'SIGKILL');
    await until(() => {
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(latePid)], { encoding: 'utf8' }).stdout.trim();
      return state === '' || state.startsWith('Z');
    });
    expect(await api.cancelTaskAgent(fixture, spec.task, 'late-child')).toEqual({ status: 'closed', pids: [] });
    // A reused provider pid is reported in its group, without a signal, on both attempts.
    const reused = await startAgent('reused');
    hc(['kill', '--json', '--', reused.terminalId]); hc(['rm', '--json', '--', reused.terminalId]);
    const reusedPid = spawn(process.execPath, [stubbornFile], { detached: true, stdio: 'ignore' }).pid!;
    writeFileSync(join(fixture, 'reused.ready.child'), String(reusedPid));
    const fields = processIdentity(reusedPid).split(/\s+/); fields[6] = String(Number(fields[6]) - 1);
    for (const name of ['binding.json', 'provider-created.json']) {
      const path = join(reused.dir, name);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      api.writeSessionArtifact(path, { ...record, provider: { ...record.provider, pid: reusedPid, identity: fields.join(' ') } }, false);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await api.cancelTaskAgent(fixture, spec.task, 'reused')).toEqual({ status: 'cleanup_pending', pids: [reusedPid], reason: 'provider_group_alive' });
    }
    expect(live(reusedPid)).toBe(true);

    // A retired terminal-runtime record stays untouched; only the operator can archive it after exit.
    const terminalRole = 'terminal-role';
    const terminalHostScript = join(fixture, 'terminal-host.mjs');
    writeFileSync(terminalHostScript, 'setInterval(() => {}, 1000);\n');
    const terminalCommand = [process.execPath, terminalHostScript];
    const terminalHost = spawn(terminalCommand[0]!, terminalCommand.slice(1), { stdio: 'ignore' });
    terminalHostPid = terminalHost.pid ?? 0;
    if (terminalHostPid === 0) throw new Error('terminal_host_pid_missing');
    await until(() => live(terminalHostPid));
    const terminalIntentId = randomUUID();
    const terminalOwnership = { disposition: 'created' as const, intent_id: terminalIntentId };
    const terminalDir = api.taskSessionDirectory(fixture, spec.task, terminalRole);
    api.ensureSessionDirectory(fixture, terminalDir);
    api.writeSessionArtifact(join(terminalDir, 'intent.json'), {
      protocol: 2, runtime: 'terminal', repository: taskRepository(fixture), intent_id: terminalIntentId,
      spec: { ...spec, role: terminalRole }, command: terminalCommand,
    });
    const terminalBinding = {
      protocol: 2, repository_id: taskRepository(fixture).repository_id, execution_root: fixture,
      runtime: 'terminal', task: spec.task, role: terminalRole, harness_kind: spec.harness_kind, command: terminalCommand,
      ownership: terminalOwnership,
      provider: { pid: terminalHostPid, identity: processIdentity(terminalHostPid), ownership: terminalOwnership },
      max_requests: 1,
    };
    api.writeSessionArtifact(join(terminalDir, 'provider-created.json'), terminalBinding);
    api.writeSessionArtifact(join(terminalDir, 'binding.json'), terminalBinding);
    const terminalBindingBytes = readFileSync(join(terminalDir, 'binding.json'), 'utf8');
    await expect(api.cancelTaskAgent(fixture, spec.task, terminalRole)).rejects.toThrow('task_agent_terminal_record_retired');
    expect(readFileSync(join(terminalDir, 'binding.json'), 'utf8')).toBe(terminalBindingBytes);
    expect(existsSync(join(terminalDir, 'close-intent.json'))).toBe(false);
    expect(existsSync(join(terminalDir, 'closed.json'))).toBe(false);
    expect(live(terminalHostPid)).toBe(true);

    // cleanupTaskWorktree on a linked checkout: dry run reports the open role, the real run closes it.
    const checkout = join(fixture, 'linked-closeout');
    run('git', ['worktree', 'add', '-qb', 'codex/linked-closeout', checkout], fixture, env);
    const linked = await startAgent('linked-role', checkout);
    // A retired engineer binding stops closeout until the operator removes or archives it.
    const linkedBindingBytes = readFileSync(join(linked.dir, 'binding.json'), 'utf8');
    api.writeSessionArtifact(join(linked.dir, 'binding.json'), {
      ...linked.binding,
      task_admission: { identity: { engineer_profile: 'legacy' } },
    }, false);
    await expect(api.cleanupTaskWorktree(fixture, checkout)).rejects.toThrow('task_agent_engineer_profile_retired');
    writeFileSync(join(linked.dir, 'binding.json'), linkedBindingBytes);
    expect(await api.cleanupTaskWorktree(fixture, checkout, true)).toEqual({ status: 'cleanup_pending', reason: 'active_roles', pids: [linked.pid] });
    expect(live(linked.pid)).toBe(true);
    const linkedOutbox = api.requestOutbox(linked.binding, linked.dir);
    mkdirSync(linkedOutbox, { recursive: true });
    api.writeSessionArtifact(join(linked.dir, 'request-1.json'), {
      protocol: 2 as const, task: spec.task, role: 'linked-role', round: 1, request_id: randomUUID(),
      context_ref: join(linkedOutbox, 'context-1.txt'), source_ref: 'fixture-source', context_sha256: `sha256:${'2'.repeat(64)}`,
      result_ref: join(linkedOutbox, 'result-1.json'), result_contract: { required_fields: ['value'], atomic_write: 'temp_rename' as const },
    });
    copyHelpers(fixture);
    mkdirSync(join(fixture, '.ai/harness/worktrees'), { recursive: true });
    writeFileSync(join(fixture, '.ai/harness/worktrees/linked-closeout.json'), `${JSON.stringify({ slug: 'linked-closeout', branch: 'codex/linked-closeout' })}\n`);
    const { writeControlledWorktreeProcessesConfig } = await import('./helpers/controlled-worktree-processes');
    writeControlledWorktreeProcessesConfig(fixture);
    const contractHelper = join(fixture, 'scripts/contract-worktree.sh');
    const helperEnv = { ...env, REPO_HARNESS_TARGET_REPO_ROOT: fixture };
    const blocked = spawnSync('bash', [contractHelper, 'cleanup', '--slug', 'linked-closeout'], { cwd: fixture, env: helperEnv, encoding: 'utf8', timeout: 15000 });
    expect(blocked.status).toBe(1);
    expect(blocked.stderr + blocked.stdout).toContain('pending_request');
    expect(existsSync(checkout)).toBe(true);
    expect(live(linked.pid)).toBe(true);
    rmSync(join(linked.dir, 'request-1.json'));
    expect(await api.cleanupTaskWorktree(fixture, checkout)).toEqual({ status: 'closed', pids: [] });
    expect([live(linked.pid), gone(linked.terminalId)]).toEqual([false, true]);
  } finally {
    // A failed group cleanup must not leave the TERM/HUP-resistant child on the host.
    for (const role of ['grouped', 'exec-member', 'late-child', 'reused']) {
      const childFile = join(fixture, `${role}.ready.child`);
      // A half-written file reads as pid 0, and kill(0) would signal this whole process group.
      const childPid = existsSync(childFile) ? Number(readFileSync(childFile, 'utf8')) : 0;
      if (childPid > 0) { try { process.kill(childPid, 'SIGKILL'); } catch { /* Already absent. */ } }
    }
    if (terminalHostPid > 0) { try { process.kill(terminalHostPid, 'SIGKILL'); } catch { /* Already absent. */ } }
  }
}), 60_000);


// A real parent retains its dead child until the caller explicitly asks it to reap.
// No Herdr/provider/model is involved; Python's Popen only waits after stdin.
test.skipIf(process.platform === 'win32' || !Bun.which('python3'))('unreaped owned child is exited while forged PID and birth identities still fail closed', async () => {
  const parent = spawn(Bun.which('python3')!, ['-u', '-c', `
import json, subprocess, sys
child = subprocess.Popen([sys.argv[1], '60'], start_new_session=True)
print(json.dumps({'pid':child.pid}), flush=True)
try:
    sys.stdin.readline()
finally:
    if child.poll() is None:
        child.kill()
    child.wait(timeout=10)
`, Bun.which('sleep')!], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      parent.once('error', reject);
      parent.stdout!.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(JSON.parse(output.split('\n')[0]!).pid); });
    });
    const proof = { pid, identity: processIdentity(pid) };
    expect(processProofAlive(proof)).toBe(true);
    expect(() => processProofAlive({ ...proof, identity: proof.identity + '-changed' })).toThrow('identity_lost');
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    let stat = '';
    while (Date.now() < deadline) {
      stat = execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim();
      if (stat.startsWith('Z')) break;
      await Bun.sleep(10);
    }
    expect(stat.startsWith('Z')).toBe(true);
    expect(() => process.kill(pid, 0)).not.toThrow(); // Not yet reaped, independent OS oracle.
    expect(processProofAlive(proof)).toBe(false);
    const pieces = proof.identity.split(/\s+/);
    const differentBirth = [...pieces]; differentBirth[6] = '1900';
    expect(() => processProofAlive({ pid, identity: differentBirth.join(' ') })).toThrow('identity_lost');
    expect(() => processProofAlive({ pid: process.pid, identity: proof.identity })).toThrow('identity_lost');
  } finally {
    parent.stdin!.end('reap\n');
    await new Promise<void>(resolve => { if (parent.exitCode !== null || parent.signalCode !== null) resolve(); else parent.once('exit', () => resolve()); });
  }
}, 15_000);

test.skipIf(process.platform === 'win32')('process proof rejects birth changes between identity and live-state snapshots', () => {
  const proof = { pid: process.pid, identity: processIdentity(process.pid) };
  const root = mkdtempSync('/tmp/ps-'); const savedPath = process.env.PATH;
  try {
    const columns = proof.identity.split(/\s+/).slice(0, 7); columns[6] = '1900';
    const altered = columns.join(' ') + ' S';
    const reply = (identity: string, state: string) => {
      writeFileSync(join(root, 'ps'), `#!${process.execPath}\nprocess.stdout.write(process.argv.at(-1).endsWith('stat=') ? ${JSON.stringify(state + '\n')} : ${JSON.stringify(identity + '\n')});\n`);
      chmodSync(join(root, 'ps'), 0o700);
    };
    reply(proof.identity, altered); process.env.PATH = root + ':' + savedPath;
    expect(() => processProofAlive(proof)).toThrow('identity_lost');
    if (process.platform === 'darwin') {
      const prefix = proof.identity.split(/\s+/).slice(0, 7).join(' ');
      const codexProof = { pid: proof.pid, identity: prefix + ' codex' };
      reply(prefix + ' (codex)', prefix + ' ?E+');
      expect(processProofAlive(codexProof)).toBe(false);
      reply(prefix + ' (codex)', prefix + ' S+');
      expect(() => processProofAlive(codexProof)).toThrow('identity_lost');
    }
  } finally { process.env.PATH = savedPath; rmSync(root, { recursive: true, force: true }); }
});
