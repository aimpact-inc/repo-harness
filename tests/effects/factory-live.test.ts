import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { projectFactoryWorkers, readFactoryTerminals } from '../../src/effects/board/factory-live';
import { decodeFactoryLive } from '../../src/core/board/bbs/factory';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import type { HcTerminal } from '../../src/effects/terminal/herdr-core';

const at = '2027-01-01T00:00:00.000Z';
const terminal = (address: string, issue: number, repository = '101'): HcTerminal => ({
  address, name: 'private terminal title', state: 'live', turn: 1, pid: 22, foreground: null, reason: null,
  labels: { [RH_LABEL.repository]: repository, [RH_LABEL.seat]: 'worker-claude-high', [RH_LABEL.issue]: String(issue), [RH_LABEL.notify]: 'on' },
  status: { app: 'claude', state: 'working', msg: 'private status message' },
});

test('Factory reads the actual SQLite PM claim and worker assignment separately from Herdr', () => {
  const store = new MailboxStore(':memory:');
  const scope = { repository_id: '101', pm_id: 'pm', repo_key: 'checkout', config_revision: 'sha256:'+'a'.repeat(64) };
  try {
    expect(store.readFactoryPmState(scope)).toBe('idle');
    store.acceptPmInput(scope, 'request-1', JSON.stringify({ text: 'private prompt' }), at);
    expect(store.readFactoryPmState(scope)).toBe('queued');
    expect(store.readFactoryPmState({ ...scope, pm_id: 'replacement' })).toBe('unknown');
    const attempt = randomUUID();
    expect(store.claimPmInput(scope, attempt, at)).not.toBeNull();
    expect(store.readFactoryPmState(scope)).toBe('running');
    expect(store.settlePmInput(scope, 'request-1', attempt, { state: 'deferred', reason: 'cancelled_before_submission', cleanup: 'confirmed', retry_at: at }, at)).toBe(true);
    expect(store.readFactoryPmState(scope)).toBe('deferred');
    const next = randomUUID(); store.claimPmInput(scope, next, at);
    expect(store.settlePmInput(scope, 'request-1', next, { state: 'unknown', reason: 'native_outcome_unknown', cleanup: 'unknown' }, at)).toBe(true);
    expect(store.readFactoryPmState(scope)).toBe('unknown');
    const add = (id: string, issue: number, address: string | null, session: string, repository_id = '101') =>
      store.registerAssignment({ repository_id, thread_id: `issue:${issue}`, role: 'worker', assignment_id: id,
        session_id: session, host: 'claude', native_session_id: null, hc_address: address, created_at: at }, randomUUID());
    add('assigned', 1, null, 'launch:test');
    add('bound', 2, 't2', 'session-two');
    add('wrong-label', 3, 't3', 'session-three');
    add('foreign', 4, 't4', 'session-four', '202');
    const source = { observed_at: at, terminals: [terminal('t2', 2), terminal('t3', 999), terminal('t4', 4, '202')] };
    const bindings = store.listFactoryWorkerBindings('101');
    const workers = projectFactoryWorkers(bindings, source);
    expect(workers).toMatchObject([
      { id: 'assigned', state: 'assigned', observed_at: null, status: null },
      { id: 'bound', state: 'observed', observed_at: at, issue: 2, status: 'working' },
      { id: 'wrong-label', state: 'unobserved', status: null },
    ]);
    expect(projectFactoryWorkers(bindings, null).find(row => row.id === 'bound')).toMatchObject({ state: 'unobserved', status: null });
    const factory = { observed_at: at, repositories: [{ repository_id: '101', operator_repository_id: 'repo_0123456789abcdef',
      pm: { state: 'unknown', observed_at: at }, workers, workers_observed_at: at }] };
    expect(JSON.stringify(factory)).not.toMatch(/private|session-two|foreign|request-1/u);
    expect(decodeFactoryLive(factory)).toEqual(factory as ReturnType<typeof decodeFactoryLive>);
    expect(() => decodeFactoryLive({ ...factory, repositories: [{ ...factory.repositories[0], workers_observed_at: null }] })).toThrow('bbs_invalid');
    add('ambiguous', 5, 't2', 'session-five');
    expect(projectFactoryWorkers(store.listFactoryWorkerBindings('101'), source).find(row => row.id === 'bound')?.status).toBeNull();
    expect(projectFactoryWorkers(bindings, { observed_at: at, terminals: [{ ...terminal('t2', 2), state: 'finished' }] }).find(row => row.id === 'bound')?.status).toBeNull();
  } finally { store.close(); }
});

test.skipIf(process.platform === 'win32')('one scoped hc snapshot closes the stream; unavailable hc is unknown', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-factory-hc-'));
  try {
    const executable = join(home, 'hc');
    writeFileSync(executable, `#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='events --json --label repo-harness.notify=on')process.exit(1);\nconsole.log(JSON.stringify(${JSON.stringify({ seq: 1, terminals: [terminal('t2', 2)] })}));setInterval(()=>{},1000);\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: home };
    const snapshot = await readFactoryTerminals(env, new AbortController().signal);
    expect(snapshot?.terminals.map(row => row.address)).toEqual(['t2']);
    expect(snapshot?.observed_at).toBeString();
    writeFileSync(executable, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
    expect(await readFactoryTerminals(env, new AbortController().signal)).toBeNull();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

for (const separate of [false, true]) test.skipIf(process.platform === 'win32')(`Factory PM observation follows the registered checkout configuration without provider reads (separate git-dir=${separate})`, async () => {
  const { realpathSync, mkdirSync, renameSync } = await import('node:fs');
  const { gitExecFileSync } = await import('../../src/effects/git/runner');
  const { resolveGitCommonDirectory } = await import('../../src/effects/git/common-directory');
  const { projectPmConfigRevision } = await import('../../src/core/board/pm-configuration');
  const { hostConfigRepositoryKey } = await import('../../src/effects/git/repository-identity');
  const { registerRepoHarnessRepo, repoHarnessRepoIdFor, setRepoHarnessAccessMode } = await import('../../src/effects/repo-registry');
  const { repoHarnessHome } = await import('../../src/effects/repo-harness-home');
  const { projectFactoryHome, readFactoryPmCheckouts } = await import('../../src/effects/board/factory-live');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-factory-project-')));
  const env = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh'),
    REPO_HARNESS_GH_BIN: join(home, 'nonexistent-gh') };
  const store = new MailboxStore(':memory:');
  try {
    const path = join(home, 'project'); mkdirSync(path);
    gitExecFileSync(['init', '-q', ...(separate ? ['--separate-git-dir', join(home, 'project-git')] : []), path], { env });
    gitExecFileSync(['-C', path, 'remote', 'add', 'origin', 'https://github.com/example/factory.git'], { env });
    mkdirSync(join(path, '.ai', 'harness'), { recursive: true });
    writeFileSync(join(path, '.ai', 'harness', 'policy.json'), '{"version":1}');
    expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);
    expect(setRepoHarnessAccessMode(path, 'read_write', { env }).registered).toBe(true);
    const operator_repository_id = repoHarnessRepoIdFor(path);
    const common = resolveGitCommonDirectory(path, undefined, undefined, env);
    if (separate) expect(common).toBe(realpathSync(join(home, 'project-git')));
    const repo_key = hostConfigRepositoryKey(common);
    const configDir = join(repoHarnessHome(env), 'repos', repo_key); mkdirSync(configDir, { recursive: true });
    const pm = { repository_database_id: 101, repository: 'example/factory', pm_id: 'pm', bot_id: null,
      brains: [{ harness: 'pi' as const, model: 'example/model' }] };
    const configPath = join(configDir, 'config.json');
    const card: import('../../src/core/board/bbs').BbsHomeV1['repositories'][number] = {
      repository_id: '101', operator_repository_id, freshness: 'unknown', parents: [], active_assignments: null,
      unread: null, held_slots: null, open_issues: null, owner_waits: null, next_check_at: null };
    const bbs = { status: '', repositories: [card], owner_waits: [], recent_merges: [], next_check_at: null };
    const read = async () => projectFactoryHome(store, bbs, null, env, await readFactoryPmCheckouts(bbs, env, new AbortController().signal), at).repositories[0]!.pm;
    expect((await read()).state).toBe('unobserved');
    writeFileSync(configPath, JSON.stringify({ pm }));
    expect(await read()).toEqual({ state: 'idle', observed_at: at });
    store.acceptPmInput({ repository_id: '101', pm_id: pm.pm_id, repo_key, config_revision: projectPmConfigRevision(pm) }, 'request', '{}', at);
    expect((await read()).state).toBe('queued');
    writeFileSync(configPath, JSON.stringify({ pm: { ...pm, repository_database_id: 202 } }));
    expect(await read()).toEqual({ state: 'unobserved', observed_at: null });
    writeFileSync(configPath, JSON.stringify({ pm }));
    const proof = await readFactoryPmCheckouts(bbs, env, new AbortController().signal);
    expect(setRepoHarnessAccessMode(path, 'read_only', { env }).registered).toBe(true);
    expect(projectFactoryHome(store, bbs, null, env, proof, at).repositories[0]!.pm.state).toBe('unobserved');
    expect(setRepoHarnessAccessMode(path, 'read_write', { env }).registered).toBe(true);
    // Keep the former root allocated to make replacement deterministic even on filesystems
    // that do not recycle inode numbers immediately. A same pathname is not an identity.
    const beforeRebind = await readFactoryPmCheckouts(bbs, env, new AbortController().signal);
    const former = join(home, 'former-project');
    renameSync(path, former);
    gitExecFileSync(['init', '-q', path], { env });
    expect(projectFactoryHome(store, bbs, null, env, beforeRebind, at).repositories[0]!.pm.state).toBe('unobserved');
    rmSync(path, { recursive: true, force: true });
    renameSync(former, path);
    expect((await read()).state).toBe('queued');
    const beforeDeletion = await readFactoryPmCheckouts(bbs, env, new AbortController().signal);
    rmSync(path, { recursive: true, force: true });
    expect(projectFactoryHome(store, bbs, null, env, beforeDeletion, at).repositories[0]!.pm.state).toBe('unobserved');
    // A new root at the same registered pathname cannot inherit the previous proof.
    gitExecFileSync(['init', '-q', path], { env });
    expect(projectFactoryHome(store, bbs, null, env, beforeDeletion, at).repositories[0]!.pm.state).toBe('unobserved');
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === 'win32')('Factory checkout probes yield the Supervisor loop and abort a pending Git child', async () => {
  const { mkdirSync, realpathSync } = await import('node:fs');
  const { repoHarnessRepoIdFor } = await import('../../src/effects/repo-registry');
  const { readFactoryPmCheckouts } = await import('../../src/effects/board/factory-live');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-factory-cancel-')));
  try {
    const path = join(home, 'project'), state = join(home, 'rh'), marker = join(home, 'started'), executable = join(home, 'git');
    mkdirSync(join(path, '.git'), { recursive: true });
    mkdirSync(state);
    const id = repoHarnessRepoIdFor(path);
    writeFileSync(join(state, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1,
      repos: [{ id, path, accessMode: 'read_write', source: 'manual', registeredAt: at, lastSeenAt: at }] }));
    writeFileSync(executable, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, 'started');setInterval(()=>{},1000);\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: state, REPO_HARNESS_GIT_BIN: executable };
    const bbs = { status: '', repositories: [{ repository_id: '101', operator_repository_id: id, freshness: 'unknown' as const,
      parents: [], active_assignments: null, unread: null, held_slots: null, open_issues: null, owner_waits: null, next_check_at: null }],
      owner_waits: [], recent_merges: [], next_check_at: null };
    const controller = new AbortController();
    const pending = readFactoryPmCheckouts(bbs, env, controller.signal);
    // This timer must be serviced while the child is still live, unlike a synchronous rev-parse.
    const deadline = Date.now() + 1_000;
    while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(5);
    expect(existsSync(marker)).toBe(true);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
