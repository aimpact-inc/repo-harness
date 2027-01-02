import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labelOwnTerminal, selfLabelingArgv } from '../../src/cli/commands/seats-labels';
import { SEAT_CONTEXT_ENV, SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
const SEAT_SANDBOX_ENV = 'REPO_HARNESS_SEAT_SANDBOX';
const SEAT_SANDBOX_POLICY_ENV = 'REPO_HARNESS_SEAT_SANDBOX_POLICY';
import { AttentionWatchError } from '../../src/effects/board/supervisor-loop';
import { mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { startSupervisor } from '../../src/effects/board/mailbox-daemon';
import { ensureSupervisor, readSupervisorKey } from '../../src/effects/board/supervisor-start';
import { selectSupervisorWatch } from '../../src/effects/board/supervisor-watch';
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
  const target = { repo_root: repo, parent: 9 };
  const cli = join(home, 'unexpected-start.ts');
  writeFileSync(join(home, 'hc'), `#!/bin/sh
echo "$1" >> "$HOME/calls"
if [ "$1" = label ]; then
  [ -z "$GH_TOKEN$ANTHROPIC_AUTH_TOKEN$SSH_AUTH_SOCK$${SEAT_MAILBOX_KEY_ENV}" ] || exit 2
  echo '{"address":"t1","state":"live","turn":1,"labels":{"repo-harness.seat":"worker"}}'
else
  exit 2
fi\n`, { mode: 0o755 });
  writeFileSync(join(home, 'gh'), `#!/bin/sh
[ "$GH_TOKEN" = fixture-token ] && [ "$SSH_AUTH_SOCK" = fixture-agent ] || exit 2
echo '{"id":123}'\n`, { mode: 0o755 });
  return { home, repo, env, target, cli };
}

function checkout(repo: string) {
  initGitRepo(repo);
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/example/fixture.git'], repo).status).toBe(0);
}

test('Supervisor guards the file and daemon before host access even when only the process holds the seat binding', async () => {
  const { home, env, cli } = fixture();
  const refused = async (seat: NodeJS.ProcessEnv) => {
    expect(() => readSupervisorKey(seat)).toThrow('A seat cannot');
    await expect(startSupervisor(seat, {})).rejects.toMatchObject({ code: 'supervisor_seat_forbidden' });
    await expect(ensureSupervisor(seat, { cliArgv: [process.execPath, cli] })).rejects.toMatchObject({ code: 'supervisor_not_running' });
  };
  for (const name of [SEAT_CONTEXT_ENV, SEAT_ENV, SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV, SEAT_MAILBOX_KEY_ENV]) {
    const seat = { ...env, [name]: 'fixture' };
    await refused(seat);
  }
  takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: 'fixture' });
  try { await refused(env); } finally { takeSeatMailboxKey({}); }
  expect(existsSync(join(home, 'calls'))).toBe(false);
  expect(existsSync(env.REPO_HARNESS_HOME)).toBe(false);
});

test('current Supervisor parent observation admits only a registered checkout and fresh repository identity, with no terminal', async () => {
  const { home, env, repo, target } = fixture();
  checkout(repo);
  const signal = new AbortController().signal;
  const select = (selection = target) => selectSupervisorWatch(selection, env, signal);
  await expect(select({ ...target, parent: 0 })).rejects.toThrow(AttentionWatchError);
  await expect(select()).rejects.toThrow('registered local checkout');
  const registration = registerRepoHarnessRepo(repo, 'manual', { env, requireAdopted: false });
  expect(registration.registered).toBe(true);
  const scope = await select();
  expect(scope).toMatchObject({ repoRoot: repo, repositoryId: 123, parent: 9 });
  expect(typeof scope.registrationId).toBe('string');
  expect(Object.keys(scope).sort()).toEqual(['parent', 'registrationId', 'repoRoot', 'repositoryId']);
  expect(existsSync(join(home, 'calls'))).toBe(false);
});

test('an auto-started Supervisor keeps the time zone of its launcher without the tokens', async () => {
  const { home, env, cli } = fixture();
  const runtime = join(home, 'runtime');
  writeFileSync(runtime, `#!/bin/sh\nenv > "$HOME/daemon.tmp" && mv "$HOME/daemon.tmp" "$HOME/daemon"\n`, { mode: 0o755 });
  const started = ensureSupervisor({ ...env, TZ: 'Asia/Tokyo' }, { cliArgv: [runtime, cli], timeoutMs: 2_000 });
  await expect(started).rejects.toMatchObject({ code: 'supervisor_start_failed' });
  const forwarded = readFileSync(join(home, 'daemon'), 'utf8').split('\n');
  expect(forwarded).toEqual(expect.arrayContaining(['TZ=Asia/Tokyo']));
  expect(forwarded.join('\n')).not.toContain('fixture-token');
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
