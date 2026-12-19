import { expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { copyHelpers } from './helpers/helper-script-fixture';
import { taskRepository } from '../src/effects/git/task-repository';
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
interface FixtureCore { fixture: string; env: NodeJS.ProcessEnv; endpoint: { socket: string } }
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
  let started = false;
  try {
    hc(['server', 'start', '--json']); started = true;
    const endpoint = { socket: join(env.XDG_RUNTIME_DIR!, 'herdr-core', `${session}.sock`) };
    if (!existsSync(endpoint.socket)) throw new Error('fixture_core_socket_missing');
    await body({ fixture, env, endpoint });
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
  const classicSpec = { task: 'classic-task', role: 'advisor', harness_kind: 'codex', endpoint, args: [], max_requests: 1 };
  const sessionDir = api.taskSessionDirectory(fixture, classicSpec.task, classicSpec.role); mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'intent.json'), JSON.stringify({ protocol: 2, runtime: 'herdr', intent_id: randomUUID(), spec: classicSpec }));
  writeFileSync(join(sessionDir, 'binding.json'), JSON.stringify({ protocol: 2, runtime: 'herdr', repository_id: taskRepository(fixture).repository_id, execution_root: fixture,
    task: classicSpec.task, role: classicSpec.role, harness_kind: 'codex', endpoint: { session: 'task-proof-0000000000000000' }, workspace_id: 'w1', pane_id: 'w1:p2', agent_name: 'advisor', max_requests: 1 }));
  expect(() => api.readTaskAgent(fixture, classicSpec.task, classicSpec.role)).toThrow(retired);
  await expect(api.closeTaskAgent(fixture, classicSpec.task, classicSpec.role)).rejects.toThrow(retired);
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
