import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labelOwnTerminal, selfLabelingArgv } from '../../src/cli/commands/seats-labels';
import { AUTOPILOT_LOCAL_AUTHORITY } from '../../src/core/board/autopilot';
import { SEAT_CONTEXT_ENV, SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
const SEAT_SANDBOX_ENV = 'REPO_HARNESS_SEAT_SANDBOX';
const SEAT_SANDBOX_POLICY_ENV = 'REPO_HARNESS_SEAT_SANDBOX_POLICY';
import { AttentionWatchError } from '../../src/effects/board/attention-inbox/attention-watch';
import { mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { startSupervisor } from '../../src/effects/board/mailbox-daemon';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { startAutopilot } from '../../src/effects/board/seats-dispatch/autopilot-store';
import { ensureSupervisor, readSupervisorKey } from '../../src/effects/board/supervisor-start';
import { assertAttentionCaller, attachAttentionWatch } from '../../src/effects/board/supervisor-watch';
import { processExists } from '../../src/effects/process-group-termination';
import { registerRepoHarnessRepo } from '../../src/effects/repo-registry';
import { takeSeatMailboxKey } from '../../src/effects/seat-mailbox-key';
import { initGitRepo, run, tmpWorkspace } from '../helpers/repo-fixture';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = tmpWorkspace('supervisor');
  roots.push(home);
  const repo = join(home, 'repo');
  mkdirSync(repo);
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'rh'), PATH: `${home}:/bin:/usr/bin`, HC_TERMINAL_ID: 't1',
    GH_TOKEN: 'fixture-token', ANTHROPIC_AUTH_TOKEN: 'fixture-token', SSH_AUTH_SOCK: 'fixture-agent' };
  const target = { repo_root: repo, repository_id: '123', parent: 9, terminal: 't1', review: false, deliver: false };
  const cli = join(home, 'unexpected-start.ts');
  writeFileSync(join(home, 'hc'), `#!/bin/sh
echo "$1" >> "$HOME/calls"
if [ "$1" = label ]; then
  [ -z "$GH_TOKEN$ANTHROPIC_AUTH_TOKEN$SSH_AUTH_SOCK$${SEAT_MAILBOX_KEY_ENV}" ] || exit 2
  echo '{"address":"t1","state":"live","turn":1,"labels":{"repo-harness.seat":"worker"}}'
elif [ -n "$CHECK_DAEMON" ]; then
  if [ -f "$HOME/wait" ]; then
    echo $$ > "$HOME/check.pid"
    exec sleep 20
  fi
  sed 's/"live"/"finished"/' "$HOME/terminal"
else
  cat "$HOME/terminal"
fi\n`, { mode: 0o755 });
  writeFileSync(join(home, 'gh'), `#!/bin/sh
[ "$GH_TOKEN" = fixture-token ] && [ "$SSH_AUTH_SOCK" = fixture-agent ] || exit 2
echo '{"id":123}'\n`, { mode: 0o755 });
  const terminal = (state = 'live', extra = {}) => writeFileSync(join(home, 'terminal'), JSON.stringify({
    address: 't1', state, turn: 1, labels: {
      'repo-harness.service': 'attention', 'repo-harness.repository': '123', 'repo-harness.parent': '9', ...extra,
    },
  }));
  terminal();
  return { home, repo, env, target, cli, terminal };
}

function checkout(repo: string) {
  initGitRepo(repo);
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/example/fixture.git'], repo).status).toBe(0);
}

test('Supervisor guards the file, daemon and watcher before host access even when only the process holds the seat binding', async () => {
  const { home, env, target, cli } = fixture();
  const refused = async (seat: NodeJS.ProcessEnv) => {
    expect(() => readSupervisorKey(seat)).toThrow('A seat cannot');
    await expect(startSupervisor(seat, {})).rejects.toMatchObject({ code: 'supervisor_seat_forbidden' });
    await expect(attachAttentionWatch(target, cli, seat, new AbortController().signal)).rejects.toMatchObject({ code: 'supervisor_seat_forbidden' });
    await expect(ensureSupervisor(seat, { cliArgv: [process.execPath, cli] })).rejects.toMatchObject({ code: 'supervisor_not_running' });
  };
  for (const name of [SEAT_CONTEXT_ENV, SEAT_ENV, SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV, SEAT_MAILBOX_KEY_ENV]) {
    const seat = { ...env, [name]: 'fixture' };
    await refused(seat);
    await expect(assertAttentionCaller(seat, 123)).rejects.toThrow('mail_caller_unbound');
  }
  takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: 'fixture' });
  try { await refused(env); } finally { takeSeatMailboxKey({}); }
  expect(existsSync(join(home, 'calls'))).toBe(false);
  expect(existsSync(env.REPO_HARNESS_HOME)).toBe(false);
});

test('Supervisor attachment rejects stale labels, unregistered or mismatched checkouts and an unmigrated auto-pilot state before reading the key', async () => {
  const { env, repo, terminal, target, cli } = fixture();
  checkout(repo);
  await assertAttentionCaller(env, 123);
  const paths = mailboxServicePaths(env);
  mkdirSync(paths.directory, { recursive: true });
  writeFileSync(cli, 'process.exit(2);');
  symlinkSync(cli, paths.supervisorKeyPath);
  const attach = (selection = target) => attachAttentionWatch(selection, cli, env, new AbortController().signal);
  await expect(attach({ ...target, terminal: 't2' })).rejects.toThrow(AttentionWatchError);
  terminal('finished');
  await expect(attach()).rejects.toThrow(AttentionWatchError);
  terminal('live', { 'repo-harness.seat': 'worker-astra-medium' });
  await expect(attach()).rejects.toThrow(AttentionWatchError);
  terminal();
  await expect(attach({ ...target, parent: 8 })).rejects.toThrow(AttentionWatchError);
  await expect(attach()).rejects.toThrow('registered local checkout');
  registerRepoHarnessRepo(repo, 'manual', { env, requireAdopted: false });
  terminal('live', { 'repo-harness.repository': '124' });
  await expect(attach({ ...target, repository_id: '124' })).rejects.toThrow('does not match the repository label');
  terminal();
  await expect(attach()).rejects.toMatchObject({ code: 'supervisor_key_unreadable' });
  const { path, state } = startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY });
  writeFileSync(path, JSON.stringify({ ...state, cadence_minutes: 45, last_advisor_tick_at: null }));
  await expect(attach({ ...target, deliver: true })).rejects.toThrow('Run rh update');
});

test('an auto-started Supervisor keeps the time zone and the digest times of its launcher without the tokens', async () => {
  const { home, env, cli } = fixture();
  const runtime = join(home, 'runtime');
  writeFileSync(runtime, `#!/bin/sh\nenv > "$HOME/daemon.tmp" && mv "$HOME/daemon.tmp" "$HOME/daemon"\n`, { mode: 0o755 });
  const started = ensureSupervisor({ ...env, TZ: 'Asia/Tokyo', REPO_HARNESS_OWNER_DIGEST_TIMES: '08:30,20:15' }, { cliArgv: [runtime, cli], timeoutMs: 2_000 });
  await expect(started).rejects.toMatchObject({ code: 'supervisor_start_failed' });
  const forwarded = readFileSync(join(home, 'daemon'), 'utf8').split('\n');
  expect(forwarded).toEqual(expect.arrayContaining(['TZ=Asia/Tokyo', 'REPO_HARNESS_OWNER_DIGEST_TIMES=08:30,20:15']));
  expect(forwarded.join('\n')).not.toContain('fixture-token');
});

test('Supervisor rejects a terminal that finished after preflight and cancels pending admission on disconnect', async () => {
  const { home, env, repo, target, cli } = fixture();
  checkout(repo);
  registerRepoHarnessRepo(repo, 'manual', { env, requireAdopted: false });
  let scheduled = 0;
  const previousMask = process.umask();
  const supervisor = await startSupervisor({ ...env, CHECK_DAEMON: '1' }, {}, {
    compose() { scheduled++; throw new Error('unexpected window'); },
  });
  const controller = new AbortController();
  const attach = () => attachAttentionWatch(target, cli, env, controller.signal);
  try {
    await expect(attach()).rejects.toThrow('mail_service_error');
    writeFileSync(join(home, 'wait'), '');
    const pending = attach();
    const marker = join(home, 'check.pid');
    const deadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
    const pid = Number(readFileSync(marker, 'utf8'));
    controller.abort();
    await pending;
    while (processExists(pid) && Date.now() < deadline) await Bun.sleep(10);
    expect(processExists(pid)).toBe(false);
    expect(scheduled).toBe(0);
  } finally {
    controller.abort();
    await supervisor.close();
    process.umask(previousMask);
  }
});

test('the Supervisor can answer its own launch and the isolated label helper preserves final agent authentication', async () => {
  const { home, env, repo, cli } = fixture();
  const previousMask = process.umask();
  const supervisor = await startSupervisor(env, {});
  try {
    await ensureSupervisor(env, { cliArgv: [process.execPath, cli] });
    const labels = { repositoryId: '123', issue: '9' };
    const key = await labelOwnTerminal('worker-astra-medium', labels, env, true);
    expect(await mailboxClientRequestAsync(env, key!, { op: 'caller_assignment' })).toEqual({
      ok: true, result: { role: 'worker', repository_id: '123', thread_id: 'issue:9' },
    });
    writeFileSync(join(repo, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(repo, 'preload.ts'), 'process.exit(31);\n');
    writeFileSync(join(repo, '.env'), `${SEAT_SANDBOX_ENV}=fixture\n`);
    const agent = join(home, 'agent');
    writeFileSync(agent, `set -e
test -n "$${SEAT_MAILBOX_KEY_ENV}"
test "$GH_TOKEN" = fixture-token
test "$ANTHROPIC_AUTH_TOKEN" = fixture-token
test "$SSH_AUTH_SOCK" = fixture-agent\n`);
    const argv = selfLabelingArgv('worker-astra-medium', labels, ['/bin/sh', agent], env);
    expect(argv.join(' ')).not.toContain('fixture-token');
    const inherited = { ...env, [SEAT_ENV]: 'orchestrator', [SEAT_REPOSITORY_ENV]: '123' };
    const launch = (env: NodeJS.ProcessEnv) => Bun.spawn(argv, { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
    for (const marker of [
      { [SEAT_SANDBOX_ENV]: 'darwin' }, { [SEAT_SANDBOX_POLICY_ENV]: '' }, { [SEAT_MAILBOX_KEY_ENV]: key! },
      { [SEAT_ENV]: 'worker-astra-medium' }, { [SEAT_REPOSITORY_ENV]: '124' },
    ]) {
      const child = launch({ ...inherited, ...marker });
      expect(await child.exited).toBe(1);
      expect(await new Response(child.stdout).text()).toBe('');
      expect(JSON.parse(await new Response(child.stderr).text())).toMatchObject({ error: 'seat_mailbox_binding_failed' });
    }
    expect((await mailboxClientRequestAsync(env, key!, { op: 'caller_assignment' })).ok).toBe(true);
    for (const launchEnv of [env, inherited]) {
      const child = launch(launchEnv);
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited, stderr).toBe(0);
      expect(await new Response(child.stdout).text()).toBe('');
      expect(stderr).toBe('');
    }
    expect([...argv, readFileSync(join(home, 'calls'), 'utf8')].join(' ')).not.toContain(readSupervisorKey(env)!);
  } finally {
    await supervisor.close();
    process.umask(previousMask);
  }
});
