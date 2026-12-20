import { afterEach, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labelOwnTerminal } from '../../src/cli/commands/seats-labels';
import { mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { startMailboxService } from '../../src/effects/board/mailbox-service';
import { writeRegistry } from '../helpers/registered-repos';
import { tmpWorkspace } from '../helpers/repo-fixture';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const caller = { repository_id: '123', assignment_id: 'fixture', host: 'codex', hc_address: 't1', session_id: 'native-fixture' } as const;
const request = { action: 'start', parent: 5, pr: 7, decision_url: 'https://github.com/example/repo/pull/7#issuecomment-42',
  head_sha: 'a'.repeat(40), subject_sha256: 'b'.repeat(64) } as const;
const refused = { kind: 'refused', code: 'caller_unverified' };

/** Install the two production modules together. Only the actor and task are fixtures in the worker's module graph. */
async function fixture() {
  const home = tmpWorkspace('cosign');
  homes.push(home);
  const repo = join(home, 'repo');
  const registry = join(home, 'rh', 'registered-repos.json');
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'rh'), PATH: home, GH_REPO: 'other/repo', GIT_DIR: '/untrusted' };
  const source = join(import.meta.dir, '../../src');
  const installed = join(home, 'installed');
  const board = join(installed, 'cli/commands/board');
  for (const path of [board, join(installed, 'effects/review'), env.REPO_HARNESS_HOME, join(repo, '.git'), join(repo, 'sub')]) {
    mkdirSync(path, { recursive: true });
  }
  for (const path of ['core', 'effects/board', 'effects/git', 'effects/terminal', 'effects/repo-registry.ts']) {
    symlinkSync(join(source, path), join(installed, path));
  }
  for (const path of ['cosign-host.ts', 'cosign-host-thread.ts']) copyFileSync(join(source, 'cli/commands/board', path), join(board, path));
  writeRegistry({ env, root: home, registry }, [repo]);
  const write = (file: string, text = '') => writeFileSync(join(home, file), text);
  const has = (file: string) => existsSync(join(home, file));
  const program = (name: string, body: string) => writeFileSync(join(home, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  const terminal = { address: 't1', turn: 3, state: 'live', cwd: join(repo, 'sub'), status: { state: 'working', app: 'codex' },
    labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': '123', 'repo-harness.parent': '5' } };
  write('terminal', JSON.stringify(terminal));
  write('provider', '{"id":123}');
  const signer = { address: 't2', turn: 1, state: 'live',
    labels: { 'repo-harness.seat': 'gatekeeper', 'repo-harness.repository': '123', 'repo-harness.pr': '7' } };
  const listing = { terminals: [signer] };
  program('hc', `case "$1 $4" in
    "get t2") echo '${JSON.stringify(signer)}' ;;
    get*|label*) /bin/cat "$HOME/terminal" ;;
    ls*) echo '${JSON.stringify(listing)}' ;;
    connect*) echo '${JSON.stringify({ jsonrpc: '2.0', id: 1, result: listing })}' ;;
    "kill t2") echo '${JSON.stringify({ ...signer, state: 'finished' })}' > "$HOME/killed"; /bin/cat "$HOME/killed" ;;
    "rm t2") echo '{"removed":"t2"}' ;;
    *) exit 1 ;; esac`);
  program('git', `case "$1 $2" in
    "rev-parse --git-common-dir") echo "$HOME/repo/.git" ;;
    "remote -v") printf 'origin\\thttps://github.com/example/repo.git (fetch)\\n' ;;
    *) exit 1 ;; esac`);
  program('gh', '[ "$PWD" = "$HOME/repo" ] && [ -z "$GIT_DIR$GH_REPO" ] && /bin/cat "$HOME/provider"');
  write('installed/effects/review/cosign-initiator.ts', `
    export function readSupervisorCosignInitiator(caller, root, env) {
      if (root !== env.HOME + '/repo' || env.GIT_DIR || env.GH_REPO || caller.host !== 'codex') throw Error(root);
      require('node:fs').writeFileSync(env.HOME + '/verified', '');
      return { harness: caller.host, session_id: caller.session_id, actual_model: 'fixture' };
    }`);
  write('installed/cli/commands/board/cosign.ts', `
    import { existsSync, writeFileSync } from 'node:fs';
    export function runHostCosign({ request, caller, repo_root, env, host, assertCurrent }) {
      if (!existsSync(env.HOME + '/verified')) throw Error('unverified');
      if (request.action === 'collect') {
        host.seatTerminals(caller.repository_id);
        writeFileSync(env.HOME + '/closing', '');
        writeFileSync(env.HOME + '/close', host.closeTerminal(request.terminal).status);
        return { kind: 'refused', code: 'cosign_unverified' };
      }
      const reserved = existsSync(env.HOME + '/reserve');
      if (reserved) assertCurrent();
      writeFileSync(env.HOME + '/waiting', '');
      const deadline = Date.now() + 15000;
      while (!existsSync(env.HOME + '/release') && Date.now() < deadline) Bun.sleepSync(5);
      if (!existsSync(env.HOME + '/release')) throw Error('blocked');
      if (existsSync(env.HOME + '/exit')) process.exit(1);
      if (existsSync(env.HOME + '/throw')) throw Error(repo_root + caller.session_id);
      if (!reserved) assertCurrent();
      writeFileSync(env.HOME + '/effect', '', { flag: 'wx' });
      return { kind: 'refused', code: 'already_reserved' };
    }`);
  const { supervisorCosign } = await import(join(board, 'cosign-host.ts')) as typeof import('../../src/cli/commands/board/cosign-host');
  const port = supervisorCosign(env);
  const control = new AbortController();
  const waitForWorker = async () => {
    const deadline = Date.now() + 15000;
    while (!has('waiting') && Date.now() < deadline) await Bun.sleep(5);
    expect(has('waiting')).toBe(true);
  };
  return { env, registry, has, write, port, control, waitForWorker };
}

test('the mailbox serves caller_assignment during a synchronous host task and rejects its next check after redispatch', async () => {
  const f = await fixture();
  const mask = process.umask();
  const service = await startMailboxService(f.env, { wake: { mailDebounceMs: 60_000 } });
  try {
    const register = () => labelOwnTerminal('orchestrator', { repositoryId: caller.repository_id }, { ...f.env, HC_TERMINAL_ID: 't1' }, true);
    const key = await register();
    const current = () => service.readOrchestratorBinding(caller.repository_id);
    const original = current();
    if (original.status !== 'observed' || !original.binding || !key) throw new Error('fixture registration failed');
    const assignment_id = original.binding.assignment_id;
    const task = f.port(request, { ...caller, assignment_id }, () => {
      const live = current();
      if (live.status !== 'observed' || live.binding?.assignment_id !== assignment_id) throw new Error(f.env.HOME);
    }, f.control.signal, () => false);
    await f.waitForWorker();
    expect(await mailboxClientRequestAsync(f.env, key, { op: 'caller_assignment' })).toEqual({
      ok: true, result: { role: 'orchestrator', thread_id: 'orchestrator', repository_id: '123' },
    });
    await register();
    f.write('release');
    expect(await task).toEqual(refused);
    expect(f.has('effect')).toBe(false);
  } finally {
    f.control.abort();
    await service.close();
    process.umask(mask);
  }
});

test('only a registered matching target reaches the worker and a new registration invalidates the previous one', async () => {
  const f = await fixture();
  const run = (parent: number) => f.port({ ...request, parent }, caller, () => {}, f.control.signal, () => false);
  expect(await run(8)).toEqual(refused);
  f.write('provider', '{"id":321}');
  expect(await run(5)).toEqual({ kind: 'refused', code: 'repository_mismatch' });
  expect(f.has('verified')).toBe(false);
  f.write('provider', '{"id":123}');
  const task = run(5);
  await f.waitForWorker();
  const registration = JSON.parse(readFileSync(f.registry, 'utf8'));
  registration.repos[0].registeredAt = '2026-12-19T01:00:00.000Z';
  writeFileSync(f.registry, JSON.stringify(registration));
  f.write('release');
  expect(await task).toEqual(refused);
  expect(f.has('effect')).toBe(false);
});

test('disconnect before the effect refuses the worker without retrying it', async () => {
  const f = await fixture();
  const task = f.port(request, caller, () => {}, f.control.signal, () => false);
  await f.waitForWorker();
  f.control.abort();
  f.write('release');
  expect(await task).toEqual(refused);
  expect(f.has('effect')).toBe(false);
});

test('disconnect after the last reservation check lets the task finish and withholds its response', async () => {
  const f = await fixture();
  f.write('reserve');
  const task = f.port(request, caller, () => {}, f.control.signal, () => false);
  await f.waitForWorker();
  f.control.abort();
  f.write('release');
  expect(await task).toEqual(refused);
  expect(f.has('effect')).toBe(true);
});

test('collection closes the listed signer only when the mailbox authorizes this request', async () => {
  const f = await fixture();
  const collect = async (canClose: () => boolean) => {
    let checks = 0;
    await f.port({ ...request, action: 'collect', terminal: 't2' }, caller, () => {}, f.control.signal, () => {
      checks++;
      return canClose();
    });
    expect(checks).toBe(1);
    return readFileSync(join(f.env.HOME, 'close'), 'utf8');
  };
  expect(await collect(() => false)).toBe('unavailable');
  expect(f.has('killed')).toBe(false);
  expect(await collect(() => { throw new Error('store closed'); })).toBe('unavailable');
  expect(f.has('killed')).toBe(false);
  expect(await collect(() => true)).toBe('closed');
  expect(f.has('killed')).toBe(true);
});

test('revocation after listing prevents the close check and keeps the signer', async () => {
  const f = await fixture();
  let checks = 0;
  const result = await f.port({ ...request, action: 'collect', terminal: 't2' }, caller, () => {
    if (f.has('closing')) throw new Error('revoked');
  }, f.control.signal, () => { checks++; return true; });
  expect(result).toEqual(refused);
  expect(readFileSync(join(f.env.HOME, 'close'), 'utf8')).toBe('unavailable');
  expect(checks).toBe(0);
  expect(f.has('killed')).toBe(false);
});

test('worker errors omit private paths and session ids and a current task returns only its own result', async () => {
  const f = await fixture();
  f.write('release');
  const run = () => f.port(request, caller, () => {}, f.control.signal, () => false);
  expect(await run()).toEqual({ kind: 'refused', code: 'already_reserved' });
  expect(f.has('effect')).toBe(true);
  f.write('throw');
  expect(await run()).toEqual(refused);
  f.write('exit');
  expect(await run()).toEqual({ kind: 'refused', code: 'cosign_unverified' });
});
