import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'fs';
import { basename, delimiter, join } from 'path';
import { commitAll, initGitRepo, run as runCmd, tmpWorkspace } from '../helpers/repo-fixture';
import {
  HERDR_APP_NOT_SENT, HERDR_SPACE_CONFLICT_CODE, HerdrSpaceConflictError, HerdrSpaceMissingError, MAX_PANES_PER_TAB,
  buildHerdrSeatPlacement, executeHerdrSeatPlacement, herdrAppCommand, herdrAppDo,
  herdrAppList, planHerdrPlacement, prepareSplitArgv, recordPendingTabPlacement, resolveRepositorySpace,
  seatLoginShell, withPendingTabPlacements, type HerdrAppTab, type ResolveRepositorySpaceOptions,
} from '../../src/effects/terminal/herdr-app';
import {
  attentionHostPorts, boardHostPorts, boardSeatTerminals, isLeftoverShell,
} from '../../src/effects/terminal/herdr-board-ports';
import {
  HerdrCoreError, hcEvents, hcGet, hcKill, hcKillAsync, hcLabel, hcList, hcListAsync, hcListTerminals,
  hcRead, hcMachineLoadAsync, hcMachinesAsync, hcReadCapacityObservation, hcReadLocalLiveTerminals, hcRm, hcRun, hcKeys, hcSend, hcSendAsync, hcServerStatusAsync, hcWait, type HcStreamItem,
} from '../../src/effects/terminal/herdr-core';
import { createMachinesReader } from '../../src/effects/operator/machines';
import { RH_LABEL, RH_NOTIFY_LABELS, RH_NOTIFY_RELAY, type HcLabels } from '../../src/effects/terminal/herdr-labels';
import { NOTIFY_SECRET_KEYS } from '../../src/core/decision/notify-secret-keys';
import { evaluateReapSeat } from '../../src/core/board/attention-inbox/reap';
import { REVIEW_SEATS } from '../../src/core/board/seats-dispatch/desk';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const TERMINAL = { address: 't4', name: 'rh-worker', state: 'live', labels: { 'repo-harness.role': 'notify-relay' },
  status: { state: 'idle', app: 'repo-harness', kind: null }, turn: 2,
  pid: 9, foreground: { pid: 9, name: 'claude', argv: ['claude'], cwd: '/w' }, reason: null, holder: 3 };
// One script stands in for both programs. FAKE_MODE picks the outcome; FAKE_OUT_<subcommand> overrides the
// reply for one subcommand; argv is logged one argument per line, and the env key names go to FAKE_ENV_LOG.
const FAKE = `#!/bin/sh
env | cut -d= -f1 >> "$FAKE_ENV_LOG"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_LOG"; done
case "$FAKE_MODE" in
  ok) eval "out=\\\${FAKE_OUT_$1:-}"; printf '%s' "\${out:-$FAKE_STDOUT}" ;;
  hang) exec sleep 5 ;;
  hc-error) printf '%s' '{"error":{"kind":"not_found","message":"no terminal \\"t9\\"","hint":"see hc ls --all"}}' >&2; exit 3 ;;
  app-error) printf '%s' '{ "error": "unknown argument \\"place\\"" }'; exit 1 ;;
  text) printf 'not json' ;;
  stream) printf '%s\\n' "$FAKE_STDOUT"; exec sleep 5 ;;
esac
`;

function fake(mode: string, stdout: unknown = {}, replies: Readonly<Record<string, unknown>> = {}) {
  const root = tmpWorkspace('hc-transport'); roots.push(root);
  const bin = join(root, 'bin'), log = join(root, 'argv.log'), envLog = join(root, 'env.log');
  mkdirSync(bin); writeFileSync(log, ''); writeFileSync(envLog, '');
  for (const name of ['hc', 'herdr-app']) { writeFileSync(join(bin, name), FAKE); chmodSync(join(bin, name), 0o755); }
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:/bin:/usr/bin`, FAKE_MODE: mode, FAKE_LOG: log, FAKE_ENV_LOG: envLog,
    FAKE_STDOUT: typeof stdout === 'string' ? stdout : JSON.stringify(stdout) };
  for (const [subcommand, reply] of Object.entries(replies)) env[`FAKE_OUT_${subcommand}`] = JSON.stringify(reply);
  return { env, root, argv: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    envKeys: () => readFileSync(envLog, 'utf8').split('\n').filter(Boolean) };
}

function failure(call: () => unknown): HerdrCoreError {
  try { call(); } catch (error) { expect(error).toBeInstanceOf(HerdrCoreError); return error as HerdrCoreError; }
  throw new Error('expected a HerdrCoreError');
}

async function asyncFailure(call: () => Promise<unknown>): Promise<HerdrCoreError> {
  return call().then(() => { throw new Error('expected a HerdrCoreError'); },
    (error: unknown) => { expect(error).toBeInstanceOf(HerdrCoreError); return error as HerdrCoreError; });
}

test('win32 child counts use one process snapshot without spawning ps and ignore stale parent PIDs', () => {
  const startTimes = new Map<number, string | null>([
    [10, 'win32:100'],
    [12, 'win32:200'],
    [13, 'win32:250'],
    [14, 'win32:300'],
    [15, 'win32:50'],  // started before reused parent 10 -> stale th32ParentProcessID
    [16, 'win32:150'], // parent 99 exited (absent from snapshot) -> stale
    [20, null],        // exited between snapshot and start-time probe -> stale
    [21, 'win32:400'],
  ]);
  const ports = boardHostPorts({}, {
    platform: 'win32',
    windowsProcessParents: () => [
      { pid: 10, ppid: 1 },
      { pid: 12, ppid: 10 },
      { pid: 13, ppid: 10 },
      { pid: 14, ppid: 12 },
      { pid: 15, ppid: 10 },
      { pid: 16, ppid: 99 },
      { pid: 20, ppid: 1 },
      { pid: 21, ppid: 20 },
    ],
    windowsStartTime: pid => startTimes.get(pid) ?? null,
    spawnProcess: () => { throw new Error('unexpected ps'); },
  });
  expect(ports.childProcessCounts()).toEqual({
    status: 'observed', counts: new Map([[10, 2], [12, 1]]), child_pids: new Map([[10, [12, 13]], [12, [14]]]),
  });
  expect(boardHostPorts({}, { platform: 'win32', windowsProcessParents: () => null }).childProcessCounts())
    .toEqual({ status: 'unavailable', reason: 'windows_process_table_unavailable' });
  expect(boardHostPorts({}, {
    platform: 'win32',
    openWindowsKernel32: () => { throw new Error('dlopen kernel32.dll failed'); },
    spawnProcess: () => { throw new Error('unexpected ps'); },
  }).childProcessCounts()).toEqual({ status: 'unavailable', reason: 'windows_process_table_unavailable' });
});

test('POSIX child counts retain the ps command and its unavailable result', () => {
  let status = 0;
  const ports = boardHostPorts({ env: { PATH: '/bin' }, timeoutMs: 500 }, {
    platform: 'darwin',
    windowsProcessParents: () => { throw new Error('unexpected Windows snapshot'); },
    spawnProcess: (file, args, options) => {
      expect([file, ...args]).toEqual(['ps', '-A', '-o', 'pid=,ppid=']);
      expect(options).toMatchObject({ encoding: 'utf8', env: { PATH: '/bin', LC_ALL: 'C' }, timeout: 500 });
      return { status, stdout: ' 12 10\nignored\n 13 10\n', stderr: '', pid: 99, signal: null, output: [] };
    },
  });
  expect(ports.childProcessCounts()).toEqual({
    status: 'observed', counts: new Map([[10, 2]]), child_pids: new Map([[10, [12, 13]]]),
  });
  status = 1;
  expect(ports.childProcessCounts()).toEqual({ status: 'unavailable', reason: 'ps_unavailable' });
});

test.if(process.platform === 'win32')('win32 child counts read a live child process from the native Tool Help snapshot', async () => {
  const child = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.sleep(30_000);'], {
    stdout: 'pipe', stderr: 'ignore',
  });
  try {
    const reader = child.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    const observed = boardHostPorts().childProcessCounts();
    expect(observed.status).toBe('observed');
    if (observed.status !== 'observed') throw new Error('expected observed snapshot');
    expect(observed.child_pids?.get(process.pid)).toContain(child.pid);
    expect(observed.counts.get(process.pid)).toBeGreaterThanOrEqual(1);
    child.kill();
    await child.exited;
    const after = boardHostPorts().childProcessCounts();
    expect(after.status).toBe('observed');
    if (after.status !== 'observed') throw new Error('expected observed snapshot');
    expect(after.child_pids?.get(process.pid) ?? []).not.toContain(child.pid);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
  }
});

// hc and herdr-app are POSIX-only binaries spawned with shell: false; fake POSIX scripts cannot run on win32.
const posixTest = test.skipIf(process.platform === 'win32');

const GET = ['get', '--json', '--', 't4'];

posixTest('aborting an async list reaps its hc child before the read settles', async () => {
  const run = fake('hang');
  const ready = join(run.root, 'ready');
  writeFileSync(join(run.root, 'bin/hc'), `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(${JSON.stringify(ready + '.tmp')}, String(process.pid));\nfs.renameSync(${JSON.stringify(ready + '.tmp')}, ${JSON.stringify(ready)});\nsetInterval(() => {}, 1000);\n`);
  const controller = new AbortController();
  const watcher = watch(run.root);
  const started = new Promise<void>(resolve => watcher.on('change', (_event, name) => { if (name === 'ready') resolve(); }));
  try {
    const result = hcListAsync(RH_NOTIFY_LABELS, { env: run.env, signal: controller.signal }).catch((error: unknown) => error);
    await started;
    const pid = Number(readFileSync(ready, 'utf8'));
    controller.abort();
    expect(await result).toMatchObject({ name: 'AbortError' });
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { controller.abort(); watcher.close(); }
});

posixTest('success: labels go in on run and list, and come back out of get', async () => {
  const run = fake('ok', { address: 't4', agent: 'claude', cwd: '/w', name: 'rh-worker', state: 'live', turn: 0 });
  expect(hcRun({ argv: ['claude', '--resume'], labels: { ...RH_NOTIFY_RELAY.labels, [RH_LABEL.task]: '1475' }, name: RH_NOTIFY_RELAY.name, cwd: '/w', noParent: true, keep: true }, { env: run.env }))
    .toEqual({ address: 't4', name: 'rh-worker', state: 'live' });
  expect(run.argv()).toEqual(['run', '--json', '--bg', '--label', 'repo-harness.role=notify-relay', '--label', 'repo-harness.task=1475',
    '--name', 'rh-notify-relay', '--cwd', '/w', '--no-parent', '--keep', '--', 'claude', '--resume']);

  const watcherRun = fake('ok', { address: 't8', state: 'live' }, { ls: { hidden_finished: 0, terminals: [] } });
  expect(attentionHostPorts({ env: watcherRun.env }).startWatcher({ repository: 1186405141, parent: 1503 }, '/w', ['bun', 'cli.ts'])).toEqual({ status: 'started', address: 't8' });
  expect(watcherRun.argv()).toContain('--keep');

  // hc omits the name of an unnamed terminal in ls rows.
  const list = fake('ok', { hidden_finished: 0, terminals: [{ address: 't4', agent: 'claude', state: 'live', turn: 0 },
    { address: 'mini-cf/t11', agent: 'claude', name: 'rh-worker', state: 'live', turn: 0 },
    { address: 'lab/odd?terminal', state: null, agent: 9 }] });
  expect(hcList(RH_NOTIFY_LABELS, { env: list.env })).toEqual([{ address: 't4', name: null, agent: 'claude', state: 'live' }]);
  expect(list.argv()).toEqual(['ls', '--json', '--label', 'repo-harness.notify=on']);
  expect(await hcListAsync(RH_NOTIFY_LABELS, { env: list.env })).toEqual([{ address: 't4', name: null, agent: 'claude', state: 'live' }]);
  expect(list.argv()).toEqual(['ls', '--json', '--label', 'repo-harness.notify=on', 'ls', '--json', '--label', 'repo-harness.notify=on']);
  // --all adds finished terminals; the repo-harness label filter stays.
  const all = fake('ok', { hidden_finished: 0, terminals: [{ address: 't1q', agent: 'sh', exit_code: 0, reason: 'exited', state: 'finished', turn: 0 }] });
  expect(hcList(RH_NOTIFY_LABELS, { env: all.env, all: true })).toEqual([{ address: 't1q', name: null, agent: 'sh', state: 'finished' }]);
  expect(await hcListAsync(RH_NOTIFY_LABELS, { env: all.env, all: true })).toEqual([{ address: 't1q', name: null, agent: 'sh', state: 'finished' }]);
  expect(all.argv()).toEqual(['ls', '--json', '--label', 'repo-harness.notify=on', '--all', 'ls', '--json', '--label', 'repo-harness.notify=on', '--all']);
  expect(failure(() => hcList({}, { env: all.env, all: true })).reason).toBe('invalid_labels');

  const get = fake('ok', TERMINAL);
  expect(hcGet('t4', { env: get.env })).toEqual({ address: 't4', name: 'rh-worker', state: 'live',
    labels: { 'repo-harness.role': 'notify-relay' }, status: { state: 'idle', app: 'repo-harness', kind: null }, turn: 2,
    pid: 9, foreground: { pid: 9, name: 'claude', argv: ['claude'], cwd: '/w' }, reason: null });
  expect(get.argv()).toEqual(GET);
  // hc counts addresses in base 30 after t1-t9: t1b is a valid address.
  expect(hcGet('t1b', { env: get.env }).address).toBe('t4');
  expect(get.argv()).toEqual([...GET, 'get', '--json', '--', 't1b']);

  const label = fake('ok', TERMINAL);
  expect(hcLabel('t4', { [RH_LABEL.task]: '1475' }, { env: label.env }).labels).toEqual({ 'repo-harness.role': 'notify-relay' });
  expect(label.argv()).toEqual(['label', '--json', '--', 't4', 'repo-harness.task=1475']);
});

posixTest('hc get decodes launch argv separately from foreground argv', () => {
  const argv = ['/bin/zsh', '-lic', 'exec "$@"', '--', 'pi', 'review task'];
  const foreground = { pid: 9, name: 'pi', argv: ['pi', '', ''], cwd: '/w' };
  for (const launch of [argv, null]) {
    const get = fake('ok', { ...TERMINAL, argv: launch, foreground });
    expect(hcGet('t4', { env: get.env })).toMatchObject({ argv: launch, foreground });
  }
  const trustRecords = { 'startup/trust': { state: 'blocked', app: 'codex', kind: 'permission' } };
  expect(hcGet('t4', { env: fake('ok', { ...TERMINAL, records: trustRecords }).env }).records).toEqual(trustRecords);
  expect(hcGet('t4', { env: fake('ok', { ...TERMINAL, records: {} }).env }).records).toEqual({});
});

posixTest('boardSeatTerminals and boardHostPorts expose foreground_cwd separately from launch cwd', () => {
  const seatLabels = { [RH_LABEL.repository]: '1186405141', [RH_LABEL.seat]: 'worker-opus-high', [RH_LABEL.issue]: '3738' };
  const withForeground = { ...TERMINAL, state: 'live' as const, address: 't4', cwd: '/Users/dev', labels: seatLabels,
    foreground: { pid: 9, name: 'claude', argv: ['claude'], cwd: '/private/tmp/repo-harness-wt-3738-reap' } };
  const withoutForeground = { ...TERMINAL, state: 'live' as const, address: 't5', cwd: '/Users/dev', labels: seatLabels, foreground: null };
  expect(boardSeatTerminals([
    { ...withForeground, agent: 'claude' },
    { ...withoutForeground, agent: 'claude' },
  ]).map(row => ({ address: row.address, cwd: row.cwd, foreground_cwd: row.foreground_cwd }))).toEqual([
    { address: 't4', cwd: '/Users/dev', foreground_cwd: '/private/tmp/repo-harness-wt-3738-reap' },
    { address: 't5', cwd: '/Users/dev', foreground_cwd: null },
  ]);

  const host = fake('ok', withForeground, {
    ls: { hidden_finished: 0, terminals: [{ address: 't4', agent: 'claude', state: 'live', turn: 2 }] },
    connect: { jsonrpc: '2.0', id: 1, result: { hidden_finished: 0, machines: [], terminals: [withForeground] } },
  });
  const observed = boardHostPorts({ env: host.env }).seatTerminals('1186405141');
  expect(observed.status === 'observed' && observed.terminals.map(row => ({ address: row.address, cwd: row.cwd, foreground_cwd: row.foreground_cwd })))
    .toEqual([{ address: 't4', cwd: '/Users/dev', foreground_cwd: '/private/tmp/repo-harness-wt-3738-reap' }]);
});

test('a standalone cosign is no review seat on the board and keeps its row, PR and raw labels', () => {
  const review = { [RH_LABEL.repository]: '42', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '45' };
  const cosign = { ...review, [RH_LABEL.cosign]: '0a7b1f60-52c4-4d0e-9a51-6f2f5f0f9c01' };
  const terminals = [review, { ...review, [RH_LABEL.parent]: '9' }, cosign].map((labels, index) =>
    ({ ...TERMINAL, state: 'live' as const, address: `t${index + 1}`, labels, status_ms: 0, agent: 'claude' }));
  const rows = boardSeatTerminals(terminals);
  expect(rows.map(row => row.labels)).toEqual([
    { seat: 'gatekeeper', issue: undefined, pr: '45', parent: undefined },
    { seat: 'gatekeeper', issue: undefined, pr: '45', parent: '9' },
    { seat: 'cosign', issue: undefined, pr: '45', parent: undefined },
  ]);
  expect(terminals[2]!.labels).toEqual(cosign);
  // A19 selects by this set. The reap input is complete, so only the seat keeps the cosign pane.
  expect(rows.map(row => REVIEW_SEATS.has(row.labels.seat!))).toEqual([true, true, false]);
  expect(rows.map(terminal => evaluateReapSeat({
    terminal, now_ms: 86_400_000, caller_terminal: null,
    worktrees: { status: 'observed', primary: '/w', linked: [], slugs: [] },
    foreground: { status: 'outside_managed_worktree' }, launch_cwd: { status: 'unknown' },
    merged_pr: { status: 'merged', pr: 45, checkout_safe: true }, children: { status: 'observed', has_live_child: false },
  }).reason)).toEqual([null, null, 'seat_not_reapable']);
});

posixTest('capacity keeps the terminal and repository for local workers only', () => {
  const labels = { [RH_LABEL.seat]: 'worker-opus-high', [RH_LABEL.repository]: '42' };
  const terminals = ['t4', 'mini/t4'].map(address => ({ ...TERMINAL, address, labels }));
  const { env } = fake('ok', { jsonrpc: '2.0', id: 1, result: { terminals } });
  const observation = hcReadCapacityObservation({ env }, ['mini'], () => new Map());
  expect(observation?.workers[0]).toMatchObject({ machine: null, address: 't4', repository_id: '42' });
  expect(observation?.workers[1]).toMatchObject({ machine: 'mini', status: 'idle' });
  expect(observation?.workers[1]).not.toHaveProperty('address');
  expect(observation?.workers[1]).not.toHaveProperty('repository_id');
});

posixTest('hcListTerminals batches full terminals over hc connect, filters remotes, strips secrets, and fails closed', () => {
  const root = tmpWorkspace('hc-connect-list'); roots.push(root);
  const bin = join(root, 'bin');
  const reqLog = join(root, 'req.jsonl');
  const envLog = join(root, 'env.log');
  mkdirSync(bin);
  writeFileSync(reqLog, '');
  writeFileSync(envLog, '');
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(envLog)}, Object.keys(process.env).join('\\n') + '\\n');
const input = fs.readFileSync(0, 'utf8').trim();
fs.appendFileSync(${JSON.stringify(reqLog)}, input + '\\n');
const mode = process.env.CONNECT_MODE || 'ok';
if (mode === 'rpc-error') {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'no core', data: { kind: 'not_found' } } }) + '\\n');
  process.exit(0);
}
if (mode === 'raw') {
  process.stdout.write(process.env.CONNECT_RAW || '');
  process.exit(0);
}
const req = JSON.parse(input);
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: JSON.parse(process.env.CONNECT_RESULT || '{}') }) + '\\n');
`);
  chmodSync(join(bin, 'hc'), 0o755);
  const baseEnv: NodeJS.ProcessEnv = { PATH: `${bin}:/bin:/usr/bin` };

  const secretEnv: NodeJS.ProcessEnv = { ...baseEnv, OSC7577_TOKEN: 'secret-osc' };
  for (const key of NOTIFY_SECRET_KEYS) secretEnv[key] = 'secret-val';
  const okResult = {
    hidden_finished: 0,
    machines: [],
    terminals: [
      TERMINAL,
      { ...TERMINAL, address: 'mini-cf/t11' },
      { address: 'lab/odd?terminal', labels: null },
    ],
  };
  const listed = hcListTerminals(RH_NOTIFY_LABELS, { env: { ...secretEnv, CONNECT_RESULT: JSON.stringify(okResult) }, all: true });
  expect(listed).toEqual([{
    address: 't4', name: 'rh-worker', state: 'live',
    labels: { 'repo-harness.role': 'notify-relay' },
    status: { state: 'idle', app: 'repo-harness', kind: null },
    turn: 2, pid: 9, foreground: { pid: 9, name: 'claude', argv: ['claude'], cwd: '/w' }, reason: null,
  }]);
  expect(JSON.parse(readFileSync(reqLog, 'utf8').trim())).toEqual({
    jsonrpc: '2.0', id: 1, method: 'terminal.list', params: { all: true, labels: { 'repo-harness.notify': 'on' } },
  });
  const leakedKeys = readFileSync(envLog, 'utf8').split('\n').filter(Boolean);
  expect(leakedKeys).not.toContain('OSC7577_TOKEN');
  for (const key of NOTIFY_SECRET_KEYS) expect(leakedKeys).not.toContain(key);

  // Refuses invalid/non-repo-harness label filter before spawning.
  const beforeCount = readFileSync(reqLog, 'utf8').trim().split('\n').filter(Boolean).length;
  expect(failure(() => hcListTerminals({}, { env: baseEnv })).reason).toBe('invalid_labels');
  expect(readFileSync(reqLog, 'utf8').trim().split('\n').filter(Boolean).length).toBe(beforeCount);

  // Refuses local terminal without repo-harness label (`unowned`).
  const unownedResult = { hidden_finished: 0, machines: [], terminals: [{ ...TERMINAL, labels: {} }] };
  expect(failure(() => hcListTerminals(RH_NOTIFY_LABELS, { env: { ...baseEnv, CONNECT_RESULT: JSON.stringify(unownedResult) } })).reason).toBe('unowned');

  // Maps JSON-RPC error.data.kind and message.
  const rpcErr = failure(() => hcListTerminals(RH_NOTIFY_LABELS, { env: { ...baseEnv, CONNECT_MODE: 'rpc-error' } }));
  expect([rpcErr.reason, rpcErr.kind]).toEqual(['failed', 'not_found']);
  expect(rpcErr.message).toContain('no core');

  // Fails closed on invalid JSON, wrong envelope, extra lines, or non-object result.
  for (const raw of [
    'not json\n',
    '{"jsonrpc":"2.0","id":2,"result":{"terminals":[]}}\n',
    '{"jsonrpc":"2.0","id":1,"result":{"terminals":[]}}\n{"jsonrpc":"2.0","id":1,"result":{"terminals":[]}}\n',
    '{"jsonrpc":"2.0","id":1,"result":null}\n',
  ]) {
    expect(failure(() => hcListTerminals(RH_NOTIFY_LABELS, { env: { ...baseEnv, CONNECT_MODE: 'raw', CONNECT_RAW: raw } })).reason).toBe('invalid_response');
  }
});

posixTest('boardHostPorts.liveChildParents reads live die_with_parent children without label ownership and fails closed on invalid or disconnected answers', () => {
  const makeChildHc = (
    listReply: unknown,
    options: { failExit?: boolean; rpcError?: { readonly kind: string; readonly message: string } } = {},
  ) => {
    const root = tmpWorkspace('hc-children'); roots.push(root);
    const bin = join(root, 'bin');
    const log = join(root, 'calls.jsonl');
    mkdirSync(bin);
    writeFileSync(log, '');
    writeFileSync(join(bin, 'hc'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'connect') {
  const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  if (req.method !== 'terminal.list' || req.params?.all !== false) process.exit(4);
  if (${JSON.stringify(options.failExit === true)}) { process.stderr.write(JSON.stringify({ error: { kind: 'failed', message: 'connect failed' } })); process.exit(1); }
  const rpcError = ${JSON.stringify(options.rpcError ?? null)};
  if (rpcError) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: rpcError.message, data: { kind: rpcError.kind } } }) + '\\n'); process.exit(0); }
  const out = ${JSON.stringify(listReply)};
  process.stdout.write((typeof out === 'string' ? out : JSON.stringify({ jsonrpc: '2.0', id: req.id, result: out })) + '\\n');
} else {
  process.exit(2);
}
`);
    chmodSync(join(bin, 'hc'), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: `${bin}:/bin:/usr/bin` };
    const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    return { env, calls };
  };

  const listTerminals = [
    { address: 't1', state: 'live', parent: null, die_with_parent: false, labels: {} },
    { address: 't2', state: 'live', parent: 't1', die_with_parent: true, labels: {} },
    { address: 'mini-cf/t7', state: 'live', parent: 't3', die_with_parent: true, labels: {} },
    { address: 't4', state: 'live', parent: 't5', die_with_parent: false, labels: {} },
    { address: 't6', state: 'finished', parent: 't5', die_with_parent: true, labels: {} },
    { address: 't8', state: 'finished', parent: 't9', die_with_parent: true, labels: {} },
    { address: 'mini-cf/t10', state: 'live', parent: 'peer/t5', die_with_parent: true, labels: {} },
    { address: 't11', state: 'live', parent: 't99', die_with_parent: true, labels: {} },
  ];

  // Omitted machines field is valid; one `hc connect` terminal.list RPC resolves every candidate without per-terminal `hc get`.
  const withoutMachines = makeChildHc({ hidden_finished: 1, terminals: listTerminals });
  expect(boardHostPorts({ env: withoutMachines.env }).liveChildParents(['t1', 't3', 't5', 't9']))
    .toEqual({ status: 'observed', parents: new Set(['t1', 't3']) });
  expect(withoutMachines.calls()).toEqual([['connect']]);

  // Connected machines[] entry is valid.
  const withConnectedMachine = makeChildHc({
    hidden_finished: 0,
    machines: [{ name: 'mini-cf', state: 'connected' }],
    terminals: listTerminals,
  });
  expect(boardHostPorts({ env: withConnectedMachine.env }).liveChildParents(['t1', 't3', 't5', 't9']))
    .toEqual({ status: 'observed', parents: new Set(['t1', 't3']) });

  // Unavailable cases: failed/malformed connect, invalid addresses, invalid state, disconnected/malformed machines, missing/invalid parent or die_with_parent, invalid candidate.
  const validList = { terminals: [{ address: 't2', state: 'live', parent: 't1', die_with_parent: true }] };
  const unavailableCases: ReadonlyArray<readonly [string, ReturnType<typeof makeChildHc>, readonly string[]]> = [
    ['connect exit failed', makeChildHc(validList, { failExit: true }), ['t1']],
    ['connect rpc error', makeChildHc(validList, { rpcError: { kind: 'not_found', message: 'gone' } }), ['t1']],
    ['connect not json', makeChildHc('not json'), ['t1']],
    ['list missing terminals', makeChildHc({ hidden_finished: 0 }), ['t1']],
    ['list invalid row state', makeChildHc({ terminals: [{ address: 't2', state: 'running', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list invalid local address', makeChildHc({ terminals: [{ address: 't1a', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list leading slash remote address', makeChildHc({ terminals: [{ address: '/t2', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list trailing slash remote address', makeChildHc({ terminals: [{ address: 'mini-cf/', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list empty segment remote address', makeChildHc({ terminals: [{ address: 'mini-cf//t2', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list whitespace remote address', makeChildHc({ terminals: [{ address: 'mini cf/t2', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list NUL remote address', makeChildHc({ terminals: [{ address: 'mini-cf\0/t2', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list bad local tail on remote address', makeChildHc({ terminals: [{ address: 'mini-cf/t0', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list odd remote address', makeChildHc({ terminals: [{ address: 'lab/odd?terminal', state: 'live', parent: 't1', die_with_parent: true }] }), ['t1']],
    ['list invalid parent address', makeChildHc({ terminals: [{ address: 't2', state: 'live', parent: 'mini-cf/bad', die_with_parent: true }] }), ['t1']],
    ['list missing parent', makeChildHc({ terminals: [{ address: 't2', state: 'live', die_with_parent: true }] }), ['t1']],
    ['machines disconnected', makeChildHc({ ...validList, machines: [{ name: 'mini-cf', state: 'disconnected' }] }), ['t1']],
    ['machines connecting', makeChildHc({ ...validList, machines: [{ name: 'mini-cf', state: 'connecting' }] }), ['t1']],
    ['machines not array', makeChildHc({ ...validList, machines: 'bad' }), ['t1']],
    ['machines entry missing state', makeChildHc({ ...validList, machines: [{ name: 'mini-cf' }] }), ['t1']],
    ['missing die_with_parent', makeChildHc({ terminals: [{ address: 't2', state: 'live', parent: 't1' }] }), ['t1']],
    ['invalid die_with_parent', makeChildHc({ terminals: [{ address: 't2', state: 'live', parent: 't1', die_with_parent: 'true' }] }), ['t1']],
    ['invalid candidate address', makeChildHc(validList), ['peer/t1']],
  ];
  for (const [label, fixture, candidates] of unavailableCases) {
    expect(boardHostPorts({ env: fixture.env }).liveChildParents(candidates).status, label).toBe('unavailable');
  }
});

posixTest('acting on one terminal: send, keys, read, wait, kill and rm check it with get first', async () => {
  const { foreground: _, ...finished } = TERMINAL;
  const act = fake('ok', TERMINAL, {
    send: { started: true, status: 'idle', turn: 3 },
    keys: { status: null, turn: 3 },
    // A partial read: hc reads only the screen of a full-screen app while it works.
    read: { complete: false, how: 'screen', text: 'ready', why: 'working' },
    // The live hc 0.1.18 wait line: `status` is the state string.
    wait: { children: [], ended: true, exit_code: null, reason: 'status', signal: null, status: 'done', terminal: 't4', turn: 3 },
    // hc omits foreground once the program has finished.
    kill: { ...finished, state: 'finished', reason: 'killed' },
    rm: { removed: 't4' },
  });
  const options = { env: act.env };
  expect(hcSend('t4', 'hello', options)).toEqual({ started: true, turn: 3 });
  expect(hcKeys('t4', ['/', 'x', 'enter'], options)).toEqual({ turn: 3 });
  expect(hcRead('t4', 5, options)).toEqual({ text: 'ready', complete: false, why: 'working' });
  expect(hcWait('t4', 1, options)).toEqual({ ended: true, reason: 'status', turn: 3, status: { state: 'done' } });
  expect(hcKill('t4', options)).toMatchObject({ state: 'finished', pid: 9, foreground: null, reason: 'killed' });
  expect(hcRm('t4', options)).toBe('t4');
  expect(act.argv()).toEqual([...GET, 'send', '--json', '--', 't4', 'hello', ...GET, 'keys', '--json', '--', 't4', '/', 'x', 'enter', ...GET, 'read', '--json', '--lines', '5', '--', 't4',
    ...GET, 'wait', '--json', '--timeout', '1', '--', 't4', ...GET, 'kill', '--json', '--', 't4', ...GET, 'rm', '--json', '--', 't4']);
  const before = act.argv().length;
  expect(await hcSendAsync('t4', 'hello', options)).toEqual({ started: true, turn: 3 });
  expect(await hcKillAsync('t4', options)).toMatchObject({ state: 'finished', reason: 'killed' });
  expect(act.argv().slice(before)).toEqual([...GET, 'send', '--json', '--', 't4', 'hello', ...GET, 'kill', '--json', '--', 't4']);
});

test('the shell that an ended agent leaves is known in one and in two login shells', () => {
  const foreground = (pid: number, name: string, ...argv: string[]) => ({ foreground: { pid, name, argv: [name, ...argv], cwd: '/w' } });
  // The terminal has pid 9. A new tab wraps the login shell of the seat in one of its own, so the open shell has another pid.
  expect([foreground(9, '/bin/zsh', '-li'), foreground(12, 'zsh', '-li'), foreground(9, '-zsh')].map(isLeftoverShell)).toEqual([true, true, true]);
  // The agent runs, a shell still starts it, or hc names no process.
  expect([foreground(12, 'claude'), foreground(9, '/bin/zsh', '-lic', '"$@"', '/bin/zsh', 'claude'), foreground(9, '/bin/sh', '-c', 'exec claude'), { foreground: null }].map(isLeftoverShell)).toEqual([false, false, false, false]);
});

posixTest('timeout: a hung hc is killed at the transport timeout', async () => {
  const hang = fake('hang');
  const started = Date.now();
  expect(failure(() => hcGet('t4', { env: hang.env, timeoutMs: 200 })).reason).toBe('timeout');
  expect((await asyncFailure(() => hcListAsync(RH_NOTIFY_LABELS, { env: hang.env, timeoutMs: 200 }))).reason).toBe('timeout');
  expect(Date.now() - started).toBeLessThan(4_000);
});

posixTest('hc error: the exit code and hc error kind are kept; malformed replies fail closed', async () => {
  const error = failure(() => hcGet('t9', { env: fake('hc-error').env }));
  expect([error.program, error.reason, error.exitCode, error.kind]).toEqual(['hc', 'failed', 3, 'not_found']);
  expect(error.message).toContain('no terminal "t9"');
  const listError = await asyncFailure(() => hcListAsync(RH_NOTIFY_LABELS, { env: fake('hc-error').env }));
  expect([listError.reason, listError.exitCode, listError.kind]).toEqual(['failed', 3, 'not_found']);
  expect(failure(() => hcGet('t4', { env: fake('text').env })).reason).toBe('invalid_response');
  for (const address of ['rh-worker', 't0', 't1a']) {
    const bad = fake('ok', { terminals: [{ ...TERMINAL, address }] });
    expect(failure(() => hcList(RH_NOTIFY_LABELS, { env: bad.env })).reason).toBe('invalid_response');
    expect((await asyncFailure(() => hcListAsync(RH_NOTIFY_LABELS, { env: bad.env }))).reason).toBe('invalid_response');
  }
  for (const invalid of [{ labels: { n: 1 } }, { pid: 0 }, { foreground: { pid: 9, name: 'claude', argv: ['claude'] } }, { reason: 1 },
    { argv: 'pi' }, { argv: ['pi', 1] }, { status: { state: 'idle', app: 23 } }, { status: { state: 'idle', kind: [] } }, { status: { state: 'idle', msg: {} } },
    { records: [] }, { records: { 'startup/trust': null } }, { records: { 'startup/trust': { state: 'blocked', app: 1 } } }]) {
    expect(failure(() => hcGet('t4', { env: fake('ok', { ...TERMINAL, ...invalid }).env })).reason).toBe('invalid_response');
  }
  expect(failure(() => hcRm('t4', { env: fake('ok', TERMINAL, { rm: { gone: 't4' } }).env })).reason).toBe('invalid_response');
});

// Fake values only: the test proves which keys reach the child, never a real credential.
const SECRETS = Object.fromEntries([...NOTIFY_SECRET_KEYS, 'OSC7577_TOKEN'].map(key => [key, `fake-${key.toLowerCase()}`]));
const leaked = (keys: readonly string[]) => [...NOTIFY_SECRET_KEYS, 'OSC7577_TOKEN'].filter(key => keys.includes(key));

posixTest('environment: no notify secret key reaches a sync, async or event-stream child from an explicit env', async () => {
  const run = fake('stream', JSON.stringify({ channel: null, seq: 1, terminals: [TERMINAL] }), { get: TERMINAL, ls: { hidden_finished: 0, terminals: [] } });
  const env: NodeJS.ProcessEnv = { ...run.env, ...SECRETS, HC_SOCKET: '/tmp/hc-fake.sock' };
  hcGet('t4', { env: { ...env, FAKE_MODE: 'ok' } });
  await hcListAsync(RH_NOTIFY_LABELS, { env: { ...env, FAKE_MODE: 'ok' } });
  let ready!: () => void;
  const received = new Promise<void>(resolve => { ready = resolve; });
  const events = hcEvents(RH_NOTIFY_LABELS, () => ready(), { env });
  await received;
  events.close();
  await events.done;
  const keys = run.envKeys();
  expect(keys.filter(key => key === 'HC_SOCKET')).toHaveLength(3);
  expect(leaked(keys)).toEqual([]);
});

posixTest('environment: Windows notify secret keys and OSC7577_TOKEN are stripped regardless of case', () => {
  const run = fake('ok', { terminals: [] });
  const options = { env: { ...run.env, webhook_key: 'dummy', osc7577_token: 'dummy-osc' }, platform: 'win32' as const };
  hcList(RH_NOTIFY_LABELS, options);
  const keys = run.envKeys();
  expect(keys).toContain('FAKE_MODE');
  expect(keys).not.toContain('webhook_key');
  expect(keys).not.toContain('osc7577_token');
});

posixTest('environment: no notify secret key reaches the child from the process.env default', () => {
  const run = fake('ok', TERMINAL);
  const saved = { ...process.env };
  Object.assign(process.env, run.env, SECRETS);
  try { hcGet('t4'); } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  const keys = run.envKeys();
  expect(keys).toContain('FAKE_MODE');
  expect(leaked(keys)).toEqual([]);
});

test('hc missing: the error names the missing program', () => {
  const empty = tmpWorkspace('hc-missing'); roots.push(empty);
  const error = failure(() => hcGet('t4', { env: { PATH: empty } }));
  expect([error.program, error.reason]).toEqual(['hc', 'missing']);
  expect(failure(() => herdrAppDo('pane.close', { pane: 'p1' }, { env: { PATH: empty } })).program).toBe('herdr-app');
});

test('scope: nested runtimes, labels outside the repo-harness set and addresses other than t<n> are refused before any spawn', () => {
  const run = fake('ok', TERMINAL);
  expect(failure(() => hcGet('t4', { env: { ...run.env, HC_TERMINAL_ID: 't1', HERDR_ENV: '1' } })).reason).toBe('nested');
  const refused: HcLabels[] = [{}, { 'herdr.space': 's1' }, { 'Bad Key': 'x', ...RH_NOTIFY_LABELS }, { 'repo-harness.owner': 'x' },
    { [RH_LABEL.role]: 'worker' }, { [RH_LABEL.notify]: 'off' }];
  for (const labels of refused) expect(failure(() => hcList(labels, { env: run.env })).reason).toBe('invalid_labels');
  for (const target of ['rh-worker', 'vps/t3', 'mini-cf/t11', 'lab/odd?terminal', 't0', 't1a', 't10000000', '-t4']) {
    for (const call of [() => hcGet(target, { env: run.env }), () => hcKill(target, { env: run.env }), () => hcRm(target, { env: run.env }),
      () => hcSend(target, 'hello', { env: run.env }), () => hcRead(target, 5, { env: run.env }),
      () => hcWait(target, 1, { env: run.env }), () => hcLabel(target, RH_NOTIFY_LABELS, { env: run.env })]) {
      expect(failure(call).reason).toBe('invalid_address');
    }
  }
  expect(run.argv()).toEqual([]);
});

posixTest('scope: a terminal without a repo-harness label is refused, and kill and rm never reach it', () => {
  const personal = fake('ok', { ...TERMINAL, labels: { 'herdr.space': 's1' } });
  for (const call of [() => hcGet('t4', { env: personal.env }), () => hcKill('t4', { env: personal.env }), () => hcRm('t4', { env: personal.env }),
    () => hcSend('t4', 'hello', { env: personal.env })]) {
    expect(failure(call).reason).toBe('unowned');
  }
  expect(personal.argv()).toEqual([...GET, ...GET, ...GET, ...GET]);
});

posixTest('herdr-app do sends one JSON object and reads its stdout error', () => {
  const ok = fake('ok', { pane: 'p12', terminal: 't5' });
  expect(herdrAppDo('pane.split', { direction: 'right', pane: 'p3', argv: ['claude'] }, { env: ok.env })).toEqual({ pane: 'p12', terminal: 't5' });
  expect(ok.argv()).toEqual(['do', 'pane.split', '{"direction":"right","pane":"p3","argv":["claude"]}']);
  const error = failure(() => herdrAppDo('tab.new', { place: 'x' }, { env: fake('app-error').env }));
  expect([error.program, error.reason, error.exitCode, error.message]).toEqual(['herdr-app', 'failed', 1, 'herdr-app_failed (exit 1): unknown argument "place"']);
  // The operator shows the argv that herdrAppDo runs, so both come from one builder.
  const keep = fake('ok', { pane: 'p4', terminal: 't12' });
  expect(herdrAppCommand('terminal.keep', { terminal: 't12' })).toEqual(['herdr-app', 'do', 'terminal.keep', '{"terminal":"t12"}']);
  expect(herdrAppDo('terminal.keep', { terminal: 't12' }, { env: keep.env })).toEqual({ pane: 'p4', terminal: 't12' });
  expect(keep.argv()).toEqual(['do', 'terminal.keep', '{"terminal":"t12"}']);
  // Untargeted pane.split is refused before spawning herdr-app (and classified as not-sent).
  for (const args of [{ direction: 'right' }, { direction: 'right', pane: '' }, { direction: 'right', pane: '   ' }, { direction: 'right', pane: 12 }]) {
    const untargeted = failure(() => herdrAppDo('pane.split', args, { env: ok.env }));
    expect([untargeted.program, untargeted.reason, HERDR_APP_NOT_SENT.has(untargeted.reason)]).toEqual(['herdr-app', 'invalid_address', true]);
  }
});

posixTest('herdrAppList decodes local and remote spaces with tab pane counts and rejects malformed responses', () => {
  const layout = {
    spaces: [
      {
        id: 'sp1', name: 'repo-harness', folder: '/repo', machine: null, active: true,
        tabs: [
          {
            id: 'tb1', name: '#2479', active: true, settled: false,
            terminals: [
              { terminal: 't10', pane: 'p1', status: 'working', app: 'pi', name: null, sub_agents: [] },
              { terminal: 't11', pane: 'p2', status: 'idle', app: 'codex', name: null, sub_agents: [] },
            ],
          },
          { id: 'tb-mod', name: 'board', active: false, settled: false, terminals: [] },
        ],
      },
      {
        id: 'mini-cf/sp2', name: 'remote', folder: '/srv/repo', machine: 'mini-cf', active: false,
        tabs: [
          {
            id: 'mini-cf/tb9', name: 'council', active: true, settled: false,
            terminals: [{ terminal: 'mini-cf/t6j7', pane: 'mini-cf/p9', status: null, app: null, name: null, sub_agents: [] }],
          },
        ],
      },
    ],
  };
  const ok = fake('ok', layout);
  const parsed = herdrAppList({ env: ok.env });
  expect(ok.argv()).toEqual(['ls']);
  expect(parsed.spaces.map(space => [space.id, space.machine, space.tabs.map(tab => [tab.id, tab.name, tab.paneCount, tab.terminals.map(t => [t.terminal, t.pane])])]))
    .toEqual([
      ['sp1', null, [['tb1', '#2479', 2, [['t10', 'p1'], ['t11', 'p2']]], ['tb-mod', 'board', 0, []]]],
      ['mini-cf/sp2', 'mini-cf', [['mini-cf/tb9', 'council', 1, [['mini-cf/t6j7', 'mini-cf/p9']]]]],
    ]);
  expect(failure(() => herdrAppList({ env: fake('app-error').env })).reason).toBe('failed');
  for (const bad of [
    {},
    { spaces: [{}] },
    { spaces: [{ id: 'sp1', name: 'r', tabs: [{ id: 'tb1', terminals: [{ terminal: 'bad', pane: 'p1' }] }] }] },
    { spaces: [{ id: 'sp1', name: 'r', tabs: [{ id: 'tb1', terminals: [{ terminal: 't1', pane: ' ' }] }] }] },
  ]) {
    expect(failure(() => herdrAppList({ env: fake('ok', bad).env })).reason).toBe('invalid_response');
  }
});

posixTest('resolveRepositorySpace selects the space by folder repository, never by name (#4067)', () => {
  const repo = realpathSync(tmpWorkspace('herdr-space-main-'));
  const other = tmpWorkspace('herdr-space-other-');
  const nonGit = tmpWorkspace('herdr-space-nongit-');
  const worktree = join(tmpWorkspace('herdr-space-wt-'), 'wt');
  roots.push(repo, other, nonGit, join(worktree, '..'));
  initGitRepo(repo);
  writeFileSync(join(repo, 'README.md'), 'main\n');
  commitAll(repo, 'init');
  mkdirSync(join(repo, 'src'));
  expect(runCmd('git', ['worktree', 'add', '-b', 'feat/wt', worktree], repo).status).toBe(0);
  initGitRepo(other);
  const space = (id: string, name: string, folder: string | null, active = false, machine: string | null = null) => ({
    id, name, folder, machine, active, tabs: [{ id: `${id}-tb`, name: '#1', active: true, terminals: [] }],
  });
  const resolveWith = (spaces: readonly unknown[], folder: string) => {
    const ok = fake('ok', { spaces });
    const env = { ...ok.env, PATH: `${ok.env.PATH}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`, GIT_DIR: join(other, '.git') };
    return resolveRepositorySpace(folder, { env });
  };
  const missing = (spaces: readonly unknown[], folder: string) => {
    try { resolveWith(spaces, folder); } catch (error) { return error; }
    return undefined;
  };
  // A space named after the repository whose folder is another repository is never selected (the mini's sp80f5 case).
  const named = space('sp-a', basename(repo), other, true);
  const right = space('sp-b', 'repo-harness-wt-4043', repo);
  const picked = resolveWith([named, right], worktree);
  expect([picked.id, picked.tabs.map(tab => tab.id)]).toEqual(['sp-b', ['sp-b-tb']]);
  // A seat folder in a linked worktree or a subdirectory resolves to the space of its repository.
  expect(resolveWith([named, right], join(repo, 'src')).id).toBe('sp-b');
  // Several matches: a space in the main worktree first, then the active space, then the lowest id.
  expect(resolveWith([space('sp-z', 'wt', worktree, true), space('sp-y', 'r', repo)], worktree).id).toBe('sp-y');
  expect(resolveWith([space('sp-2', 'r', repo), space('sp-3', 'r', repo, true)], worktree).id).toBe('sp-3');
  expect(resolveWith([space('sp-5', 'r', repo), space('sp-4', 'r', repo)], worktree).id).toBe('sp-4');
  // A subdirectory of the main worktree is not the primary checkout root: the inactive root space still ranks first.
  expect(resolveWith([space('sp-s', 'sub', join(repo, 'src'), true), space('sp-r', 'r', repo)], worktree).id).toBe('sp-r');
  // No match from a linked worktree subdirectory: the error names the primary checkout root, not the seat folder.
  mkdirSync(join(worktree, 'sub'));
  const wtMissing = missing([named], join(worktree, 'sub')) as Error;
  expect(wtMissing.message).toContain(`in the repository ${repo}.`);
  expect(wtMissing.message).not.toContain(worktree);
  // A repository with a separate git directory: the main worktree still ranks first, and the error names the seat folder.
  const split = tmpWorkspace('herdr-space-split-');
  const splitMeta = tmpWorkspace('herdr-space-split-meta-');
  const splitWt = join(tmpWorkspace('herdr-space-split-wt-'), 'wt');
  roots.push(split, splitMeta, join(splitWt, '..'));
  expect(runCmd('git', ['init', '-q', '--separate-git-dir', join(splitMeta, 'git'), split], split).status).toBe(0);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']]) {
    expect(runCmd('git', ['config', key, value], split).status).toBe(0);
  }
  writeFileSync(join(split, 'README.md'), 'split\n');
  commitAll(split, 'init');
  expect(runCmd('git', ['worktree', 'add', '-b', 'feat/split', splitWt], split).status).toBe(0);
  expect(resolveWith([space('sp-a1', 'wt', splitWt, true), space('sp-b1', 'main', split)], splitWt).id).toBe('sp-b1');
  mkdirSync(join(split, 'src'));
  expect(resolveWith([space('sp-s1', 'sub', join(split, 'src'), true), space('sp-r1', 'main', split)], splitWt).id).toBe('sp-r1');
  // Git cannot name the primary root from a separate git directory, so the error names the seat checkout root.
  mkdirSync(join(splitWt, 'sub'));
  const splitMissing = missing([named], join(splitWt, 'sub')) as Error;
  expect(splitMissing.message).toContain(`in the repository ${realpathSync(splitWt)}.`);
  expect(splitMissing.message).not.toContain(join(splitWt, 'sub'));
  expect(splitMissing.message).not.toContain(splitMeta);
  // A primary checkout folder whose name ends in a space still ranks first (git output keeps the trailing space).
  const spaced = join(realpathSync(tmpWorkspace('herdr-space-spaced-')), 'proj ');
  const spacedWt = join(tmpWorkspace('herdr-space-spaced-wt-'), 'wt');
  roots.push(join(spaced, '..'), join(spacedWt, '..'));
  mkdirSync(spaced);
  initGitRepo(spaced);
  writeFileSync(join(spaced, 'README.md'), 'spaced\n');
  commitAll(spaced, 'init');
  expect(runCmd('git', ['worktree', 'add', '-b', 'feat/spaced', spacedWt], spaced).status).toBe(0);
  expect(resolveWith([space('sp-l', 'wt', spacedWt, true), space('sp-p', 'p', spaced)], spacedWt).id).toBe('sp-p');
  // A separate git directory named `.git`: from the primary checkout the error names the checkout, not the metadata folder.
  const dotMeta = join(realpathSync(tmpWorkspace('herdr-space-dot-meta-')), 'metadata');
  const dotCheckout = join(realpathSync(tmpWorkspace('herdr-space-dot-')), 'checkout');
  roots.push(join(dotMeta, '..'), join(dotCheckout, '..'));
  mkdirSync(dotMeta);
  expect(runCmd('git', ['init', '-q', '--separate-git-dir', join(dotMeta, '.git'), dotCheckout], dotMeta).status).toBe(0);
  mkdirSync(join(dotCheckout, 'sub'));
  const dotMissing = missing([named], join(dotCheckout, 'sub')) as Error;
  expect(dotMissing.message).toContain(`in the repository ${dotCheckout}.`);
  expect(dotMissing.message).not.toContain(dotMeta);
  // No local space of the repository fails closed: another repository, a non-git folder, no folder, a remote space.
  for (const spaces of [[named], [space('sp-n', 'n', nonGit)], [space('sp-e', 'e', null), space('sp-w', 'w', ' ')],
    [space('mini-cf/sp-r', 'r', repo, true, 'mini-cf')]]) {
    const error = missing(spaces, worktree);
    expect(error).toBeInstanceOf(HerdrSpaceMissingError);
    expect((error as HerdrSpaceMissingError).code).toBe('seat_space_missing');
  }
  // A seat folder outside any git repository fails closed too.
  expect(missing([right], nonGit)).toBeInstanceOf(HerdrSpaceMissingError);
});

function createLiveSpaceFixture() {
  const repoX = realpathSync(tmpWorkspace('herdr-space-x-'));
  const repoX2 = realpathSync(tmpWorkspace('herdr-space-x2-'));
  const repoY = realpathSync(tmpWorkspace('herdr-space-y-'));
  const nonGit = realpathSync(tmpWorkspace('herdr-space-home-'));
  const worktreeX = join(tmpWorkspace('herdr-space-x-wt-'), 'wt');
  const worktreeY = join(tmpWorkspace('herdr-space-y-wt-'), 'wt');
  roots.push(repoX, repoX2, repoY, nonGit, join(worktreeX, '..'), join(worktreeY, '..'));
  for (const dir of [repoX, repoX2, repoY]) {
    initGitRepo(dir);
    writeFileSync(join(dir, 'README.md'), 'main\n');
    commitAll(dir, 'init');
  }
  expect(runCmd('git', ['worktree', 'add', '-b', 'feat/x', worktreeX], repoX).status).toBe(0);
  expect(runCmd('git', ['worktree', 'add', '-b', 'feat/y', worktreeY], repoY).status).toBe(0);

  const mkSpace = (
    id: string,
    name: string,
    folder: string | null,
    terminals: readonly string[] = [],
    active = false,
    machine: string | null = null,
  ) => ({
    id,
    name,
    folder,
    machine,
    active,
    tabs: terminals.length === 0
      ? []
      : [{
          id: `${id}-tb`,
          name: '1',
          active: true,
          terminals: terminals.map((terminal, idx) => ({ terminal, pane: `${id}-p${idx + 1}`, name: null, status: null, app: null })),
        }],
  });

  const liveTerm = (
    address: string,
    opts: {
      readonly state?: 'live' | 'finished';
      readonly cwd?: string | null;
      readonly foregroundCwd?: string | null;
      readonly labels?: Readonly<Record<string, string>>;
    } = {},
  ) => ({
    address,
    state: opts.state ?? 'live',
    labels: opts.labels ?? {},
    cwd: opts.cwd ?? null,
    foreground: opts.foregroundCwd === undefined || opts.foregroundCwd === null
      ? null
      : { pid: 10, name: 'zsh', argv: ['zsh'], cwd: opts.foregroundCwd },
  });

  const stub = fake('ok', {});
  const resolveLive = (
    spaces: readonly unknown[],
    terminals: readonly unknown[],
    folder: string,
    extra: Partial<ResolveRepositorySpaceOptions> & { readonly connectReply?: unknown } = {},
  ) => {
    const { connectReply, ...resolveOpts } = extra;
    const env = {
      ...stub.env,
      FAKE_STDOUT: JSON.stringify({ spaces }),
      FAKE_OUT_connect: JSON.stringify(connectReply ?? { jsonrpc: '2.0', id: 1, result: { hidden_finished: 0, machines: [], terminals } }),
      PATH: `${stub.env.PATH}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      GIT_DIR: join(repoY, '.git'),
    };
    return resolveRepositorySpace(folder, { ...resolveOpts, env });
  };

  const failLive = (
    spaces: readonly unknown[],
    terminals: readonly unknown[],
    folder: string,
    extra: Partial<ResolveRepositorySpaceOptions> & { readonly connectReply?: unknown } = {},
  ) => {
    try { resolveLive(spaces, terminals, folder, extra); } catch (error) { return error; }
    return undefined;
  };

  return { repoX, repoX2, repoY, nonGit, worktreeX, worktreeY, mkSpace, liveTerm, resolveLive, failLive };
}

posixTest('resolveRepositorySpace cross-checks live seats and terminal cwds and refuses conflicting spaces (#4174)', () => {
  const { repoX, repoX2, repoY, nonGit, worktreeX, worktreeY, mkSpace, liveTerm, resolveLive, failLive } = createLiveSpaceFixture();

  // AC 1a: Space A has generic $HOME folder and an unlabeled live terminal with cwd (or foreground cwd) in Repo X;
  // Space B has stale folder pointing to Repo X while hosting live Repo Y orchestrator seats.
  const spaceACwd = mkSpace('sp-a', 'repo-x', nonGit, ['t1']);
  const spaceBConflict = mkSpace('sp-b', 'repo-y', repoX, ['t2', 't3'], true);
  const termsACwd = [
    liveTerm('t1', { cwd: nonGit, foregroundCwd: worktreeX }),
    liveTerm('t2', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t3', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
  ];
  expect(resolveLive([spaceBConflict, spaceACwd], termsACwd, repoX).id).toBe('sp-a');
  expect(resolveLive([spaceBConflict, spaceACwd], termsACwd, worktreeX).id).toBe('sp-a');

  // AC 1b: Space A has generic $HOME folder and live Repo X orchestrator seat; beats Space C with Repo X workers and refuses Space B.
  const spaceAOrchestrator = mkSpace('sp-a-orch', 'x-home', nonGit, ['t1']);
  const spaceCWorkers = mkSpace('sp-c-wrk', 'x-workers', repoX, ['t4'], true);
  const termsWithSeats = [
    liveTerm('t1', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t2', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t3', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t4', { cwd: worktreeX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
  ];
  expect(resolveLive([spaceBConflict, spaceCWorkers, spaceAOrchestrator], termsWithSeats, worktreeX).id).toBe('sp-a-orch');

  // Explicit repositoryId selects a generic $HOME space when its matching seat has a target Git launch cwd, refuses
  // Space B even when Space B's foreign seat has a non-Git cwd, and never lets a non-Git-launched seat establish a match.
  const termsExplicitTargetLaunch = [
    liveTerm('t1', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t2', { cwd: null, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
  ];
  expect(resolveLive([spaceBConflict, spaceAOrchestrator], termsExplicitTargetLaunch, repoX, { repositoryId: '100' }).id).toBe('sp-a-orch');
  const termsLabelOnly = [
    liveTerm('t1', { cwd: nonGit, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t2', { cwd: null, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
  ];
  expect(failLive([spaceBConflict, spaceAOrchestrator], termsLabelOnly, repoX, { repositoryId: '100' })).toBeInstanceOf(HerdrSpaceConflictError);

  // A space with stale folder pointing to Repo Y but hosting ONLY live Repo X seats is selected for Repo X and refused for Repo Y.
  const spaceStaleY = mkSpace('sp-stale-y', 'actual-x', repoY, ['t1']);
  const termsOnlyX = [liveTerm('t1', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } })];
  expect(resolveLive([spaceStaleY], termsOnlyX, repoX).id).toBe('sp-stale-y');
  const conflictForY = failLive([spaceStaleY], termsOnlyX, repoY);
  expect(conflictForY).toBeInstanceOf(HerdrSpaceConflictError);
  expect((conflictForY as HerdrSpaceConflictError).code).toBe(HERDR_SPACE_CONFLICT_CODE);

  // AC 2: When only Space B exists (stale folder matching Repo X, live labeled seats belong to Repo Y),
  // resolveRepositorySpace fails closed with an explicit conflict error naming space, folder, and live seat mismatch.
  const onlyConflict = failLive([spaceBConflict], termsACwd.slice(1), worktreeX);
  expect(onlyConflict).toBeInstanceOf(HerdrSpaceConflictError);
  expect(onlyConflict).toBeInstanceOf(HerdrSpaceMissingError);
  expect((onlyConflict as HerdrSpaceConflictError).code).toBe('seat_space_conflict');
  expect((onlyConflict as Error).message).toContain('sp-b');
  expect((onlyConflict as Error).message).toContain('"repo-y"');
  expect((onlyConflict as Error).message).toContain(`folder=${repoX}`);
  expect((onlyConflict as Error).message).toContain('repo-harness.repository=200 (t2[orchestrator], t3[orchestrator])');

  // A pre-existing mixed space (Repo X orchestrator + misrouted Repo Y worker) is never selected; fails closed when no clean space exists.
  const spaceMixed = mkSpace('sp-mixed', 'mixed', repoX, ['t1', 't5'], true);
  const termsMixed = [
    liveTerm('t1', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t5', { cwd: worktreeY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-deep' } }),
  ];
  const mixedError = failLive([spaceMixed], termsMixed, repoX);
  expect(mixedError).toBeInstanceOf(HerdrSpaceConflictError);
  expect((mixedError as Error).message).toContain('repo-harness.repository=100');
  expect((mixedError as Error).message).toContain('repo-harness.repository=200 (t5[worker-deep])');

  // A Repo Y labeled seat whose foreground momentarily visits Repo X still counts as Repo Y (launch cwd is Repo Y).
  const termsFgVisit = [
    liveTerm('t2', { cwd: repoY, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
  ];
  expect(failLive([mkSpace('sp-b', 'repo-y', repoX, ['t2'])], termsFgVisit, repoX)).toBeInstanceOf(HerdrSpaceConflictError);
  // In Repo Y's own space (folder=repoY), a Y seat briefly visiting X is neither a match nor a conflict for X.
  const foreignVisitOnly = failLive([mkSpace('sp-y', 'repo-y', repoY, ['t2'])], termsFgVisit, repoX);
  expect(foreignVisitOnly).toBeInstanceOf(HerdrSpaceMissingError);
  expect(foreignVisitOnly).not.toBeInstanceOf(HerdrSpaceConflictError);

  // Round-1 P1 regressions (#4174): inferred repositoryId poisoning and unlabeled foreground visits from foreign spaces.
  const p1Cases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
    readonly expectedSpaceId: string;
  }> = [
    {
      label: 'inferred-repository-id-misroutes: mislabeled worker in X never promotes Y orchestrator or non-git Y orchestrator',
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t10'], true),
        mkSpace('sp-z', 'y-home', nonGit, ['t11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t10', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t12', { cwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'inferred-repository-id-misroutes: non-git labeled shell in Y visiting X foreground never seeds inference',
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t10', 't11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t10', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t12', { cwd: nonGit, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'inferred-repository-id-misroutes: solo non-git labeled shell in Y space visiting X never beats clean X folder',
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t12', { cwd: nonGit, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'unlabeled-foreground-visit-misroutes: Y space with shell in Y and second Y-launched shell visiting X loses to X folder',
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t10', 't11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t10', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t11', { cwd: repoY, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'unlabeled-foreground-visit-misroutes: $HOME space with shell in Y and another visiting X loses to clean X folder',
      spaces: [
        mkSpace('sp-y', 'mixed-home', nonGit, ['t10', 't11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: repoY }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: nonGit, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'unlabeled-foreground-visit-misroutes: single Y-launched shell visiting X in Y space loses to clean X folder',
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t11', { cwd: repoY, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: nonGit, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'seat-repository-id-ignored (1a): HOME-launched Y-labeled orchestrator visiting X never beats clean X-folder space',
      spaces: [
        mkSpace('sp-home', 'home-y', nonGit, ['t11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t12', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'seat-repository-id-ignored (1a sibling): HOME space with uncorroborated Y-labeled orchestrator plus unlabeled shell in X never beats clean X-folder space',
      spaces: [
        mkSpace('sp-home', 'home-y', nonGit, ['t10', 't11'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t12']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'seat-repository-id-ignored (1b): single HOME-launched X-labeled orchestrator visiting Y in X-folder space does not unilaterally conflict',
      spaces: [mkSpace('sp-x', 'repo-x', repoX, ['t11'])],
      terminals: [
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'seat-repository-id-ignored (1c): single mislabeled X pane seeding inferred repoId never lets HOME-launched orchestrator in non-X space outrank X-folder space',
      spaces: [
        mkSpace('sp-home', 'home-y', nonGit, ['t10'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t11']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'seat-repository-id-ignored (1c sibling): inferred repoId in HOME space with orchestrator + unlabeled X shell still loses to X-folder space',
      spaces: [
        mkSpace('sp-home', 'home-y', nonGit, ['t10', 't12'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t11']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t12', { cwd: nonGit, foregroundCwd: repoX }),
        liveTerm('t11', { cwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'foreground-foreign-repository-evidence-lost: /tmp-launched Y-labeled shell in Y marks Y-id foreign and excludes HOME space hosting another Y-labeled shell',
      spaces: [
        mkSpace('sp-home', 'home-mixed', nonGit, ['t10', 't11'], true),
        mkSpace('sp-tmp', 'tmp-y', join(worktreeY, '..'), ['t12']),
        mkSpace('sp-x', 'repo-x', repoX, ['t13']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: join(worktreeY, '..'), foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t13', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'foreground-foreign-repository-evidence-lost sibling: same 3-space layout even when HOME Y-labeled shell visits X foreground',
      spaces: [
        mkSpace('sp-home', 'home-mixed', nonGit, ['t10', 't11'], true),
        mkSpace('sp-tmp', 'tmp-y', join(worktreeY, '..'), ['t12']),
        mkSpace('sp-x', 'repo-x', repoX, ['t13']),
      ],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
        liveTerm('t12', { cwd: join(worktreeY, '..'), foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t13', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-x',
    },
    {
      label: 'foreground-visit-overrides-target-seat-label: two independent clones X/X2 with HOME-launched X-labeled tab visiting Y still select X over visiting Y space',
      spaces: [
        mkSpace('sp-x', 'repo-x', repoX, ['t10', 't11']),
        mkSpace('sp-x2', 'repo-x2', repoX2, ['t12']),
        mkSpace('sp-y', 'repo-y', repoY, ['t13'], true),
      ],
      terminals: [
        liveTerm('t10', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t12', { cwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t13', { cwd: repoY, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
    },
  ];
  for (const tc of p1Cases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, tc.label).toBe(tc.expectedSpaceId);
  }
  // Without the Y fallback space, the two-clone X/X2 layout with a HOME-launched X-labeled tab visiting Y still resolves to sp-x (no conflict).
  expect(
    resolveLive(
      [
        mkSpace('sp-x', 'repo-x', repoX, ['t10', 't11']),
        mkSpace('sp-x2', 'repo-x2', repoX2, ['t12']),
      ],
      [
        liveTerm('t10', { cwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t12', { cwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
      repoX,
    ).id,
  ).toBe('sp-x');
  // Without sp-x, the HOME space carrying a Y-labeled shell proven foreign by the /tmp-launched Y shell fails closed with conflict.
  const fgForeignConflict = failLive(
    [
      mkSpace('sp-home', 'home-mixed', nonGit, ['t10', 't11'], true),
      mkSpace('sp-tmp', 'tmp-y', join(worktreeY, '..'), ['t12']),
    ],
    [
      liveTerm('t10', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
      liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
      liveTerm('t12', { cwd: join(worktreeY, '..'), foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
    ],
    repoX,
  );
  expect(fgForeignConflict).toBeInstanceOf(HerdrSpaceConflictError);
  expect((fgForeignConflict as Error).message).toContain('sp-home');
  expect((fgForeignConflict as Error).message).toContain('repo-harness.repository=200 (t10[worker-opus-high])');
  // Terminal-only candidates (no matching space.folder and no verified target seat) fail closed as missing whenever
  // any contrary checkout evidence or uncorroborated labeled seat exists (#4174 Round-1 P1s on PR #4199).
  const missingTerminalOnlyCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
  }> = [
    {
      label: 'foreign-checkout-admitted-by-terminal-evidence: Y-folder space with active Y shell plus visiting shell',
      spaces: [mkSpace('sp-y', 'repo-y', repoY, ['t10', 't11'], true)],
      terminals: [
        liveTerm('t10', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t11', { cwd: repoY, foregroundCwd: repoX }),
      ],
    },
    {
      label: 'foreign-checkout-admitted-by-terminal-evidence: Y-folder space with only Y-launched unlabeled shell visiting X',
      spaces: [mkSpace('sp-y-only', 'repo-y', repoY, ['t11'])],
      terminals: [liveTerm('t11', { cwd: repoY, foregroundCwd: repoX })],
    },
    {
      label: 'foreign-checkout-admitted-by-terminal-evidence: Y-folder space with HOME-launched unlabeled shell visiting X',
      spaces: [mkSpace('sp-y-folder', 'repo-y', repoY, ['t11'])],
      terminals: [liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX })],
    },
    {
      label: 'foreign-checkout-admitted-by-terminal-evidence: generic space with Y-launched unlabeled shell visiting X',
      spaces: [mkSpace('sp-home-yl', 'home', nonGit, ['t11'])],
      terminals: [liveTerm('t11', { cwd: repoY, foregroundCwd: repoX })],
    },
    {
      label: 'foreign-checkout-admitted-by-terminal-evidence: generic space with live Y shell and separate X-launched unlabeled shell',
      spaces: [mkSpace('sp-home-mixed', 'home', nonGit, ['t10', 't11'])],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: repoY }),
        liveTerm('t11', { cwd: repoX, foregroundCwd: repoX }),
      ],
    },
    {
      label: 'seat-repository-id-ignored (1a no-X): HOME space with uncorroborated Y-labeled orchestrator visiting X fails closed when no X space exists',
      spaces: [mkSpace('sp-home-y', 'home-y', nonGit, ['t11'])],
      terminals: [
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
    {
      label: 'seat-repository-id-ignored (1a no-X sibling): HOME space with uncorroborated Y-labeled orchestrator plus unlabeled X shell fails closed when no X space exists',
      spaces: [mkSpace('sp-home-y2', 'home-y', nonGit, ['t10', 't11'])],
      terminals: [
        liveTerm('t10', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t11', { cwd: nonGit, foregroundCwd: repoX }),
      ],
    },
  ];
  for (const tc of missingTerminalOnlyCases) {
    const err = failLive(tc.spaces, tc.terminals, repoX);
    expect(err, tc.label).toBeInstanceOf(HerdrSpaceMissingError);
    expect(err, tc.label).not.toBeInstanceOf(HerdrSpaceConflictError);
  }

  // A Y-folder space whose live panes are all unlabeled X-launched terminals has a stale folder (#4342): it is selected
  // alone, ranks below an X-folder space, and stays missing once any pane launched outside X joins it.
  const staleFolderSpace = mkSpace('sp-y-stale', basename(repoX), repoY, ['t11', 't12']);
  const staleFolderTerms = [liveTerm('t11', { cwd: repoX, foregroundCwd: repoX }), liveTerm('t12', { cwd: worktreeX })];
  expect(resolveLive([staleFolderSpace], staleFolderTerms, repoX).id).toBe('sp-y-stale');
  expect(resolveLive([staleFolderSpace, mkSpace('sp-x-empty', 'x', repoX)], staleFolderTerms, repoX).id).toBe('sp-x-empty');
  const staleWithHomePane = failLive(
    [mkSpace('sp-y-stale', basename(repoX), repoY, ['t11', 't12', 't13'])],
    [...staleFolderTerms, liveTerm('t13', { cwd: nonGit, foregroundCwd: nonGit })],
    repoX,
  );
  expect(staleWithHomePane).toBeInstanceOf(HerdrSpaceMissingError);
  expect(staleWithHomePane).not.toBeInstanceOf(HerdrSpaceConflictError);

  // Fallback: space.folder === target with no conflicting live labeled seats (e.g. finished foreign pane or unlabeled $HOME shell) is selected.
  const spaceFallback = mkSpace('sp-fb', 'fb', repoX, ['t8', 't9']);
  const termsFallback = [
    liveTerm('t8', { state: 'finished', cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
    liveTerm('t9', { cwd: repoY, foregroundCwd: nonGit }),
  ];
  expect(resolveLive([spaceFallback], termsFallback, worktreeX).id).toBe('sp-fb');

  // AC 3: Preserve #4067 invariants with live terminals: name alone never selects a space of Repo Y, and remote spaces never match.
  const misnamedLive = mkSpace('sp-named', basename(repoX), repoY, ['t2'], true);
  const remoteLive = mkSpace('mini-cf/sp-rem', 'remote-x', repoX, ['mini-cf/t1'], true, 'mini-cf');
  const missingErr = failLive([misnamedLive, remoteLive], [liveTerm('t2', { cwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } })], worktreeX);
  expect(missingErr).toBeInstanceOf(HerdrSpaceMissingError);
  expect(missingErr).not.toBeInstanceOf(HerdrSpaceConflictError);
  expect((missingErr as HerdrSpaceMissingError).code).toBe('seat_space_missing');

  // Fail closed when spaces hold live panes and `hc connect` fails or returns malformed data (never silently trust stale space.folder).
  const hcFailed = failLive([spaceBConflict], [], repoX, { connectReply: { bad: true } });
  expect(hcFailed).toBeInstanceOf(HerdrCoreError);
  expect((hcFailed as HerdrCoreError).program).toBe('hc');
  expect((hcFailed as HerdrCoreError).reason).toBe('invalid_response');

  // hcReadLocalLiveTerminals skips remote and finished rows, keeps unlabeled rows, and fails closed on invalid local rows.
  const okList = fake('ok', {}, {
    connect: {
      jsonrpc: '2.0',
      id: 1,
      result: {
        terminals: [
          liveTerm('t1', { cwd: nonGit, foregroundCwd: repoX }),
          liveTerm('t2', { state: 'finished', cwd: repoY }),
          { address: 'mini-cf/t7', state: 'live', labels: null },
        ],
      },
    },
  });
  expect(hcReadLocalLiveTerminals({ env: okList.env })).toEqual([
    { address: 't1', labels: {}, cwd: nonGit, foregroundCwd: repoX },
  ]);
  const badList = fake('ok', {}, {
    connect: { jsonrpc: '2.0', id: 1, result: { terminals: [{ address: 't1', state: 'live', labels: 'bad' }] } },
  });
  expect(failure(() => hcReadLocalLiveTerminals({ env: badList.env })).reason).toBe('invalid_response');
});

posixTest('resolveRepositorySpace keeps explicit and inferred repositoryId bound to target checkout ownership (#4174)', () => {
  const { repoX, repoX2, repoY, nonGit, worktreeX, mkSpace, liveTerm, resolveLive, failLive } = createLiveSpaceFixture();

  // Explicit repositoryId must not let a seat anchored in an independent clone (X2) or distinct repo (Y), or a
  // HOME-launched matching-ID seat outside the target launch cwd, outrank or hijack X (#4174).
  const explicitIdCheckoutCases: ReadonlyArray<{
    readonly label: string;
    readonly repositoryId: string;
    readonly folder: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
    readonly expectedSpaceId: string;
    readonly foreignOnlySpaces: readonly unknown[];
    readonly foreignOnlyConflict: boolean;
  }> = [
    {
      label: 'independent clone X2 with X2-launched orchestrator labeled <X-id> never outranks clean X space',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-x2', 'repo-x2', repoX2, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: repoX2, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-x2', 'repo-x2', repoX2, ['t20'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'distinct repo Y with Y-launched orchestrator never outranks X when launch accidentally passes Y repositoryId',
      repositoryId: '200',
      folder: repoX,
      spaces: [
        mkSpace('sp-y', 'repo-y', repoY, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: repoY, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-y', 'repo-y', repoY, ['t20'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'HOME-launched orchestrator working in X2 foreground never outranks clean X space under explicit <X-id>',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-x2-home', 'x2-home', nonGit, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-x2-home', 'x2-home', nonGit, ['t20'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'unanchored HOME-launched orchestrator inside X2-foldered space never outranks clean X space under explicit <X-id>',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-x2', 'repo-x2', repoX2, ['t20', 't22'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t22', { cwd: repoX2, foregroundCwd: repoX2 }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-x2', 'repo-x2', repoX2, ['t20', 't22'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'stale X-foldered space hosting X2-launched orchestrator labeled <X-id> is rejected as conflict in favor of clean worktree space',
      repositoryId: '100',
      folder: worktreeX,
      spaces: [
        mkSpace('sp-stale-x2', 'stale-x2', repoX, ['t20'], true),
        mkSpace('sp-wt', 'wt-x', worktreeX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: repoX2, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: worktreeX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-wt',
      foreignOnlySpaces: [mkSpace('sp-stale-x2', 'stale-x2', repoX, ['t20'], true)],
      foreignOnlyConflict: true,
    },
    {
      label: 'HOME-launched orchestrator inside foreign-folder clone X2 visiting X foreground never outranks clean X space under explicit <X-id>',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-x2', 'repo-x2', repoX2, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-x2', 'repo-x2', repoX2, ['t20'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'HOME-launched orchestrator in generic HOME space visiting X foreground never outranks clean X space under explicit <X-id>',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-home', 'home-x', nonGit, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-home', 'home-x', nonGit, ['t20'], true)],
      foreignOnlyConflict: false,
    },
    {
      label: 'HOME-launched orchestrator in generic HOME space returned to HOME never outranks clean X space under explicit <X-id>',
      repositoryId: '100',
      folder: repoX,
      spaces: [
        mkSpace('sp-home', 'home-x', nonGit, ['t20'], true),
        mkSpace('sp-x', 'repo-x', repoX, ['t21']),
      ],
      terminals: [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-x',
      foreignOnlySpaces: [mkSpace('sp-home', 'home-x', nonGit, ['t20'], true)],
      foreignOnlyConflict: false,
    },
  ];
  for (const tc of explicitIdCheckoutCases) {
    expect(resolveLive(tc.spaces, tc.terminals, tc.folder, { repositoryId: tc.repositoryId }).id, tc.label).toBe(tc.expectedSpaceId);
    const onlyErr = failLive(tc.foreignOnlySpaces, tc.terminals, tc.folder, { repositoryId: tc.repositoryId });
    expect(onlyErr, tc.label).toBeInstanceOf(tc.foreignOnlyConflict ? HerdrSpaceConflictError : HerdrSpaceMissingError);
    if (!tc.foreignOnlyConflict) expect(onlyErr, tc.label).not.toBeInstanceOf(HerdrSpaceConflictError);
  }
  // Round-1 P1 (#4201 repository-label-overrides-checkout-ownership): a HOME-launched matching-ID orchestrator in a stale
  // target-worktree-folder space returned to HOME must not raise that space's rank above the clean primary checkout space.
  expect(
    resolveLive(
      [
        mkSpace('sp-stale-wt', 'wt-x', worktreeX, ['t20'], true),
        mkSpace('sp-primary', 'repo-x', repoX, ['t21']),
      ],
      [
        liveTerm('t20', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t21', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      repoX,
      { repositoryId: '100' },
    ).id,
  ).toBe('sp-primary');
  // Without an explicit repositoryId, a HOME-launched seat whose own foreground cwd and space folder both resolve to
  // target must not be classified as foreign solely from another matching-ID seat launched in B or visiting B.
  const targetAnchoredNonGitCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
  }> = [
    {
      label: 'HOME-launched orchestrator in A-space with foreground A alongside matching-ID seat launched in clone B',
      spaces: [
        mkSpace('sp-a', 'repo-x', repoX, ['t30']),
        mkSpace('sp-b', 'repo-x2', repoX2, ['t31'], true),
      ],
      terminals: [
        liveTerm('t30', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t31', { cwd: repoX2, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
    },
    {
      label: 'HOME-launched orchestrator in A-space with foreground A alongside matching-ID HOME-launched seat in generic space visiting B',
      spaces: [
        mkSpace('sp-a', 'repo-x', repoX, ['t30']),
        mkSpace('sp-home', 'home-b', nonGit, ['t31'], true),
      ],
      terminals: [
        liveTerm('t30', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t31', { cwd: nonGit, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
    },
  ];
  for (const tc of targetAnchoredNonGitCases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, tc.label).toBe('sp-a');
  }
  // Round-2 P1 (#4201 foreign-seat-exception-outranks-clean-space): a space relying on the target-anchored non-Git
  // foreign-seat waiver must rank below any clean eligible space (even a primary space whose shell is at $HOME).
  const waivedForeignRankingCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
  }> = [
    {
      label: 'linked worktree with unlabeled W shell + HOME-launched B orchestrator visiting W loses to clean primary A space with shell at $HOME',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t32', 't33'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t30']),
        mkSpace('sp-b', 'repo-b', repoY, ['t31']),
      ],
      terminals: [
        liveTerm('t30', { cwd: repoX, foregroundCwd: nonGit }),
        liveTerm('t31', { cwd: repoY, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t32', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t33', { cwd: nonGit, foregroundCwd: worktreeX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
    {
      label: 'same waived linked-worktree layout when B label is corroborated by a HOME-launched seat visiting B from a generic space',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t32', 't33'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t30']),
        mkSpace('sp-home-b', 'home-b', nonGit, ['t31']),
      ],
      terminals: [
        liveTerm('t30', { cwd: repoX, foregroundCwd: nonGit }),
        liveTerm('t31', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t32', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t33', { cwd: nonGit, foregroundCwd: worktreeX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
  ];
  for (const tc of waivedForeignRankingCases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, tc.label).toBe('sp-a');
  }
  // Round-3 P1 (#4201 waiver-demotion-promotes-foreign-seat): a folder-only candidate carrying a labeled terminal whose
  // effective cwd resolves to a foreign Git checkout must rank below a waived target-anchored candidate.
  const foreignEffectiveLabeledRankingCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
    readonly expectedSpaceId: string;
  }> = [
    {
      label: 'primary A with HOME-launched <A-id> orchestrator in A beats linked worktree W hosting HOME-launched <B-id> orchestrator in B (no other B seats)',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t32', 't33'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t30', 't34']),
        mkSpace('sp-a2', 'repo-a2', repoX2, ['t31']),
        mkSpace('sp-b', 'repo-b', repoY, ['t35']),
      ],
      terminals: [
        liveTerm('t30', { cwd: repoX, foregroundCwd: repoX }),
        liveTerm('t34', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t31', { cwd: repoX2, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t32', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t33', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t35', { cwd: repoY, foregroundCwd: repoY }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'waived worktree space beats primary folder-only space carrying uncorroborated HOME-launched labeled seat in B',
      spaces: [
        mkSpace('sp-primary-foreign', 'repo-a', repoX, ['t32', 't33'], true),
        mkSpace('sp-wt-waived', 'wt-a', worktreeX, ['t34']),
        mkSpace('sp-a2', 'repo-a2', repoX2, ['t31']),
      ],
      terminals: [
        liveTerm('t34', { cwd: nonGit, foregroundCwd: worktreeX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t31', { cwd: repoX2, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t32', { cwd: repoX, foregroundCwd: repoX }),
        liveTerm('t33', { cwd: nonGit, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
      expectedSpaceId: 'sp-wt-waived',
    },
  ];
  for (const tc of foreignEffectiveLabeledRankingCases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, tc.label).toBe(tc.expectedSpaceId);
  }
  // Round-1 P1 (#4207 verified-seat-bypasses-live-foreign-checkout): a verified target seat in a mixed space carrying
  // live foreign launch or effective checkout evidence must never outrank a clean space (both inferred and explicit ID);
  // a stale space.folder alone with zero live foreign checkout panes still keeps verified-seat priority.
  const mixedVerifiedSeatCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
    readonly expectedSpaceId: string;
  }> = [
    {
      label: 'B-folder space with live unlabeled B shell + verified A worker loses to clean primary A (shell in A)',
      spaces: [
        mkSpace('sp-b', 'repo-b', repoY, ['t40', 't41'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t42']),
      ],
      terminals: [
        liveTerm('t40', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'B-folder space with live unlabeled B shell + verified A worker loses to clean primary A (shell at $HOME)',
      spaces: [
        mkSpace('sp-b', 'repo-b', repoY, ['t40', 't41'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t42']),
      ],
      terminals: [
        liveTerm('t40', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'generic HOME space with HOME-launched unlabeled shell in B + verified A orchestrator loses to clean primary A',
      spaces: [
        mkSpace('sp-home', 'home', nonGit, ['t40', 't41'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t42']),
      ],
      terminals: [
        liveTerm('t40', { cwd: nonGit, foregroundCwd: repoY }),
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'linked worktree space with B-launched unlabeled shell visiting A + verified A orchestrator loses to clean primary A',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t40', 't41'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t42']),
      ],
      terminals: [
        liveTerm('t40', { cwd: repoY, foregroundCwd: repoX }),
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'linked worktree space with verified A orchestrator + HOME-launched matching-ID orchestrator in independent clone A2 loses to clean primary A',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t40', 't41'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t42']),
      ],
      terminals: [
        liveTerm('t40', { cwd: nonGit, foregroundCwd: repoX2, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'stale B-folder space with ONLY verified A orchestrator and zero live foreign checkout panes still beats unlabeled clean A space',
      spaces: [
        mkSpace('sp-stale-b', 'actual-a', repoY, ['t41']),
        mkSpace('sp-a', 'repo-a', repoX, ['t42'], true),
      ],
      terminals: [
        liveTerm('t41', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t42', { cwd: repoX, foregroundCwd: repoX }),
      ],
      expectedSpaceId: 'sp-stale-b',
    },
  ];
  for (const tc of mixedVerifiedSeatCases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, `${tc.label} (inferred)`).toBe(tc.expectedSpaceId);
    expect(resolveLive(tc.spaces, tc.terminals, repoX, { repositoryId: '100' }).id, `${tc.label} (explicit)`).toBe(tc.expectedSpaceId);
  }
  // Round-1 P1 (#4207 unverified-label-inherits-clean-terminal-rank): any candidate carrying unverified repository
  // label(s) must rank below clean folder matches, even when a separate unlabeled pane provides target checkout evidence.
  const unverifiedLabelRankingCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
    readonly repositoryId?: string;
    readonly expectedSpaceId: string;
  }> = [
    {
      label: 'linked worktree with unlabeled W shell + sole HOME-launched B-labeled orchestrator at $HOME loses to clean primary A (shell at $HOME)',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t50', 't51'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t52']),
      ],
      terminals: [
        liveTerm('t50', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t51', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t52', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'linked worktree with unlabeled W shell + sole HOME-launched B-labeled orchestrator in W loses to clean primary A (shell at $HOME)',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t50', 't51'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t52']),
      ],
      terminals: [
        liveTerm('t50', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t51', { cwd: nonGit, foregroundCwd: worktreeX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t52', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'primary space with unlabeled A shell + sole HOME-launched B-labeled orchestrator in A loses to clean worktree space (shell at $HOME)',
      spaces: [
        mkSpace('sp-primary-unverified', 'repo-a', repoX, ['t50', 't51'], true),
        mkSpace('sp-wt-clean', 'wt-a', worktreeX, ['t52']),
      ],
      terminals: [
        liveTerm('t50', { cwd: repoX, foregroundCwd: repoX }),
        liveTerm('t51', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t52', { cwd: worktreeX, foregroundCwd: nonGit }),
      ],
      expectedSpaceId: 'sp-wt-clean',
    },
    {
      label: 'explicit <A-id>: linked worktree with unlabeled W shell + HOME-launched <A-id> orchestrator at $HOME loses to clean primary A',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t50', 't51'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t52']),
      ],
      terminals: [
        liveTerm('t50', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t51', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t52', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      repositoryId: '100',
      expectedSpaceId: 'sp-a',
    },
    {
      label: 'explicit <A-id>: linked worktree with unlabeled W shell + HOME-launched <A-id> orchestrator in W loses to clean primary A',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t50', 't51'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t52']),
      ],
      terminals: [
        liveTerm('t50', { cwd: worktreeX, foregroundCwd: worktreeX }),
        liveTerm('t51', { cwd: nonGit, foregroundCwd: worktreeX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t52', { cwd: repoX, foregroundCwd: nonGit }),
      ],
      repositoryId: '100',
      expectedSpaceId: 'sp-a',
    },
  ];
  for (const tc of unverifiedLabelRankingCases) {
    const opts = tc.repositoryId === undefined ? {} : { repositoryId: tc.repositoryId };
    expect(resolveLive(tc.spaces, tc.terminals, repoX, opts).id, tc.label).toBe(tc.expectedSpaceId);
  }
  // Round-2 P1 (#4207 foreign-checkout-outranks-target-space): an unlabeled folder-match candidate with live foreign
  // checkout evidence (tier -2) must rank below target spaces holding a HOME-launched A-labeled orchestrator or a verified
  // A-labeled orchestrator with a visiting shell (tier -1) in both inferred and explicit modes.
  const unlabeledForeignCheckoutRankingCases: ReadonlyArray<{
    readonly label: string;
    readonly spaces: readonly unknown[];
    readonly terminals: readonly unknown[];
  }> = [
    {
      label: 'primary A with live A shell + HOME-launched A-labeled orchestrator beats linked worktree W whose only shell is in foreign B',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t60'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t61', 't62']),
      ],
      terminals: [
        liveTerm('t60', { cwd: worktreeX, foregroundCwd: repoY }),
        liveTerm('t61', { cwd: repoX, foregroundCwd: repoX }),
        liveTerm('t62', { cwd: nonGit, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
    {
      label: 'primary A with verified A-labeled orchestrator + shell visiting foreign B beats linked worktree W whose only shell is in foreign B',
      spaces: [
        mkSpace('sp-w', 'wt-a', worktreeX, ['t60'], true),
        mkSpace('sp-a', 'repo-a', repoX, ['t61', 't62']),
      ],
      terminals: [
        liveTerm('t60', { cwd: worktreeX, foregroundCwd: repoY }),
        liveTerm('t61', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t62', { cwd: repoX, foregroundCwd: repoY }),
      ],
    },
  ];
  for (const tc of unlabeledForeignCheckoutRankingCases) {
    expect(resolveLive(tc.spaces, tc.terminals, repoX).id, `${tc.label} (inferred)`).toBe('sp-a');
    expect(resolveLive(tc.spaces, tc.terminals, repoX, { repositoryId: '100' }).id, `${tc.label} (explicit)`).toBe('sp-a');
  }
  // Round-1 P1 (#4210 foreign-space-remains-eligible) + Round-3 P1 (#4207 foreign-space-wins-after-misplaced-seat):
  // any nonmatching-folder space carrying live foreign launch or effective checkout evidence is excluded even when it
  // hosts a misplaced verified target seat (refused alone, and loses to A-folder space whose sole shell is visiting B)
  // in both inferred and explicit repositoryId modes; a stale B-folder space with zero live foreign panes stays clean.
  const nonMatchingFolderLiveForeignCheckoutCases: ReadonlyArray<{
    readonly label: string;
    readonly mixedSpace: unknown;
    readonly mixedTerminals: readonly unknown[];
  }> = [
    {
      label: 'B-folder space with live B-launched shell + misplaced verified A orchestrator',
      mixedSpace: mkSpace('sp-b', 'repo-b', repoY, ['t70', 't71'], true),
      mixedTerminals: [
        liveTerm('t70', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
    {
      label: 'B-folder space with HOME-launched shell currently in B + misplaced verified A worker',
      mixedSpace: mkSpace('sp-b', 'repo-b', repoY, ['t70', 't71'], true),
      mixedTerminals: [
        liveTerm('t70', { cwd: nonGit, foregroundCwd: repoY }),
        liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
    },
    {
      label: 'generic HOME-folder space with B-launched shell + misplaced verified A orchestrator',
      mixedSpace: mkSpace('sp-home', 'home', nonGit, ['t70', 't71'], true),
      mixedTerminals: [
        liveTerm('t70', { cwd: repoY, foregroundCwd: repoY }),
        liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } }),
      ],
    },
    {
      label: 'generic HOME-folder space with HOME-launched shell currently in B + misplaced verified A worker',
      mixedSpace: mkSpace('sp-home', 'home', nonGit, ['t70', 't71'], true),
      mixedTerminals: [
        liveTerm('t70', { cwd: nonGit, foregroundCwd: repoY }),
        liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
    },
    {
      label: 'generic HOME-folder space with B-launched shell visiting A + misplaced verified A worker',
      mixedSpace: mkSpace('sp-home', 'home', nonGit, ['t70', 't71'], true),
      mixedTerminals: [
        liveTerm('t70', { cwd: repoY, foregroundCwd: repoX }),
        liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
    },
  ];
  for (const tc of nonMatchingFolderLiveForeignCheckoutCases) {
    for (const [mode, opts] of [['inferred', {}], ['explicit', { repositoryId: '100' }]] as const) {
      const aloneErr = failLive([tc.mixedSpace], tc.mixedTerminals, repoX, opts);
      expect(aloneErr, `${tc.label} alone (${mode})`).toBeInstanceOf(HerdrSpaceMissingError);
      expect(aloneErr, `${tc.label} alone (${mode})`).not.toBeInstanceOf(HerdrSpaceConflictError);
      const pairedSpaces = [tc.mixedSpace, mkSpace('sp-a', 'repo-a', repoX, ['t72'])];
      const pairedTerminals = [...tc.mixedTerminals, liveTerm('t72', { cwd: repoX, foregroundCwd: repoY })];
      expect(
        resolveLive(pairedSpaces, pairedTerminals, repoX, opts).id,
        `${tc.label} vs A-folder space visiting B (${mode})`,
      ).toBe('sp-a');
    }
  }
  // Positive control: stale B-folder space with verified A seat and zero live foreign checkout panes remains selectable alone.
  const staleBOnlySpace = [mkSpace('sp-stale-b', 'actual-a', repoY, ['t71'])];
  const staleBOnlyTerms = [liveTerm('t71', { cwd: repoX, foregroundCwd: repoX, labels: { [RH_LABEL.repository]: '100', [RH_LABEL.seat]: 'orchestrator' } })];
  expect(resolveLive(staleBOnlySpace, staleBOnlyTerms, repoX).id).toBe('sp-stale-b');
  expect(resolveLive(staleBOnlySpace, staleBOnlyTerms, repoX, { repositoryId: '100' }).id).toBe('sp-stale-b');
  // Negative guard: if the HOME-launched seat in a stale target-foldered space sits in HOME (not target foreground),
  // another space's foreign seat with the same ID still proves conflict.
  expect(
    failLive(
      [
        mkSpace('sp-stale', 'repo-x', repoX, ['t30']),
        mkSpace('sp-y', 'repo-y', repoY, ['t31']),
      ],
      [
        liveTerm('t30', { cwd: nonGit, foregroundCwd: nonGit, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'orchestrator' } }),
        liveTerm('t31', { cwd: repoY, foregroundCwd: repoY, labels: { [RH_LABEL.repository]: '200', [RH_LABEL.seat]: 'worker-opus-high' } }),
      ],
      repoX,
    ),
  ).toBeInstanceOf(HerdrSpaceConflictError);
});

test('planHerdrPlacement packs up to 3 panes via rightmost pane.split and suffixes overflow tabs', () => {
  const tab = (id: string, name: string | null, panes: readonly [string, string][]): HerdrAppTab => ({
    id, name, active: false, paneCount: panes.length,
    terminals: panes.map(([terminal, pane]) => ({ terminal, pane, name: null, status: null, app: null })),
  });
  expect(MAX_PANES_PER_TAB).toBe(3);
  // Existing < 3 pane tab splits right of its rightmost pane.
  expect(planHerdrPlacement({ tabs: [tab('tb1', '#2479', [['t1', 'p1'], ['t2', 'p2']])], baseTabName: '#2479' }))
    .toEqual({ action: 'pane.split', pane: 'p2', tabId: 'tb1', tabName: '#2479' });
  // Prefix boundary: #10 does not match #100.
  expect(planHerdrPlacement({ tabs: [tab('tb1', '#100', [['t1', 'p1']])], baseTabName: '#10' }))
    .toEqual({ action: 'tab.new', name: '#10' });
  // Full 3-pane tab opens <base> 2; once <base> 2 exists with < 3 panes it splits there; when both are full opens <base> 3.
  const full1 = tab('tb1', '#2479', [['t1', 'p1'], ['t2', 'p2'], ['t3', 'p3']]);
  expect(planHerdrPlacement({ tabs: [full1], baseTabName: '#2479' })).toEqual({ action: 'tab.new', name: '#2479 2' });
  const open2 = tab('tb2', '#2479 2', [['t4', 'p4']]);
  expect(planHerdrPlacement({ tabs: [full1, open2], baseTabName: '#2479' }))
    .toEqual({ action: 'pane.split', pane: 'p4', tabId: 'tb2', tabName: '#2479 2' });
  const full2 = tab('tb2', '#2479 2', [['t4', 'p4'], ['t5', 'p5'], ['t6', 'p6']]);
  expect(planHerdrPlacement({ tabs: [full1, full2], baseTabName: '#2479' })).toEqual({ action: 'tab.new', name: '#2479 3' });
  // Preferred worker terminal splits right of that worker tab's rightmost pane while < 3 panes; falls back to PR#<pr> when full.
  expect(planHerdrPlacement({ tabs: [tab('tb1', '#2479', [['t10', 'p1'], ['t11', 'p2']])], baseTabName: 'PR#2485', preferredTerminals: ['t10'] }))
    .toEqual({ action: 'pane.split', pane: 'p2', tabId: 'tb1', tabName: '#2479' });
  expect(planHerdrPlacement({ tabs: [tab('tb1', '#2479', [['t10', 'p1'], ['t11', 'p2'], ['t12', 'p3']])], baseTabName: 'PR#2485', preferredTerminals: ['t10'] }))
    .toEqual({ action: 'tab.new', name: 'PR#2485' });
  // A 0-terminal mod tab cannot be split and still reserves its base name.
  expect(planHerdrPlacement({ tabs: [tab('tb0', 'council', [])], baseTabName: 'council' }))
    .toEqual({ action: 'tab.new', name: 'council 2' });
});

test.skipIf(process.platform === 'win32')('prepareSplitArgv, buildHerdrSeatPlacement, executeHerdrSeatPlacement, and withPendingTabPlacements start existing-tab splits via hc run in the target cwd', () => {
  const root = tmpWorkspace('split-cwd'); roots.push(root);
  const worktree = join(root, "wt 'quoted' $HOME");
  mkdirSync(worktree, { recursive: true });
  const canonicalWorktree = realpathSync(worktree);
  const shellEnv = { HOME: root, ZDOTDIR: root, PATH: '/usr/bin:/bin' };

  // Unwrapped argv wraps in seatLoginShell with -- <task> (even leading '-') and runs in the process cwd without injecting cd.
  const probe = ['/bin/sh', '-c', 'printf "%s|%s|%s" "$(pwd)" "$1" "$2"', 'probe'];
  const splitUnwrapped = prepareSplitArgv(probe, '-lead-dash prompt');
  expect(splitUnwrapped[1]).toBe('-lic');
  const runUnwrapped = spawnSync(splitUnwrapped[0], splitUnwrapped.slice(1), { cwd: worktree, env: shellEnv, encoding: 'utf8' });
  expect([runUnwrapped.status, runUnwrapped.stdout]).toEqual([0, `${canonicalWorktree}|--|-lead-dash prompt`]);

  // Already-wrapped seatLoginShell argv is not double-wrapped and forwards -- <task> cleanly.
  const fakeBun = join(root, 'fake-bun');
  writeFileSync(fakeBun, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const labeled = seatLoginShell([
    '/bin/sh', '-c', 'export PATH="${PATH:+$PATH:}${2:+$2:}${0%/*}"; "$0" "$1" seats label worker --repository-id 1 --issue 42 && shift 2 && exec "$@"',
    fakeBun, 'cli.ts', '/usr/bin', ...probe,
  ]);
  const splitLabeled = prepareSplitArgv(labeled, 'Task: issue #42');
  expect(splitLabeled).toEqual([...labeled, '--', 'Task: issue #42']);
  const runLabeled = spawnSync(splitLabeled[0], splitLabeled.slice(1), { cwd: worktree, env: shellEnv, encoding: 'utf8' });
  expect([runLabeled.status, runLabeled.stdout]).toEqual([0, `${canonicalWorktree}|--|Task: issue #42`]);

  // buildHerdrSeatPlacement emits hc.run (with explicit folder, space, tabId) when joining a <3-pane tab, and tab.new for a new tab.
  const tabWithPane: HerdrAppTab = { id: 'tb1', name: '#42', active: true, paneCount: 1, terminals: [{ terminal: 't1', pane: 'p1', name: null, status: null, app: null }] };
  const splitPlacement = buildHerdrSeatPlacement({ space: 'sp1', folder: worktree, argv: labeled, task: 'Task: issue #42', baseTabName: '#42', tabs: [tabWithPane] });
  expect(splitPlacement).toEqual({ command: 'hc.run', space: 'sp1', tabId: 'tb1', pane: 'p1', folder: worktree, machine: null, argv: splitLabeled, tabName: '#42' });
  const tabPlacement = buildHerdrSeatPlacement({ space: 'sp1', folder: worktree, argv: labeled, task: 'Task: issue #42', focus: false, baseTabName: '#42', tabs: [] });
  expect(tabPlacement).toEqual({ command: 'tab.new', tabName: '#42', args: { name: '#42', space: 'sp1', folder: worktree, argv: labeled, task: 'Task: issue #42', focus: false } });

  // executeHerdrSeatPlacement runs hc run --bg --keep --no-parent --cwd <worktree> --label herdr.space=... --label herdr.tab=... for local splits.
  const ok = fake('ok', { address: 't21', state: 'live', cwd: worktree });
  expect(executeHerdrSeatPlacement(splitPlacement, { env: ok.env })).toEqual({ space: 'sp1', tab: 'tb1', terminal: 't21' });
  expect(ok.argv()).toEqual([
    'run', '--json', '--bg', '--keep', '--no-parent',
    '--cwd', worktree, '--label', 'herdr.space=sp1', '--label', 'herdr.tab=tb1',
    '--', ...splitLabeled,
  ]);

  // Remote tabs strip the <machine>/ prefix from herdr.space / herdr.tab labels and pass --on <machine>.
  const remoteTab: HerdrAppTab = { id: 'mini-cf/tb9', name: 'council', active: true, paneCount: 1, machine: 'mini-cf', terminals: [{ terminal: 'mini-cf/t6j7', pane: 'mini-cf/p9', name: null, status: null, app: null }] };
  const remotePlacement = buildHerdrSeatPlacement({ space: 'mini-cf/sp2', folder: '/srv/wt', argv: labeled, baseTabName: 'council', tabs: [remoteTab] });
  expect(remotePlacement).toMatchObject({ command: 'hc.run', space: 'mini-cf/sp2', tabId: 'mini-cf/tb9', machine: 'mini-cf', folder: '/srv/wt' });
  const remoteOk = fake('ok', { address: 'mini-cf/t7', state: 'live', cwd: '/srv/wt' });
  expect(executeHerdrSeatPlacement(remotePlacement, { env: remoteOk.env })).toEqual({ space: 'mini-cf/sp2', tab: 'mini-cf/tb9', terminal: 'mini-cf/t7' });
  expect(remoteOk.argv().slice(0, 13)).toEqual([
    'run', '--json', '--bg', '--keep', '--no-parent', '--on', 'mini-cf',
    '--cwd', '/srv/wt', '--label', 'herdr.space=sp2', '--label', 'herdr.tab=tb9',
  ]);

  // Validation and missing hc fail closed as HERDR_APP_NOT_SENT before spawning hc.
  const notSentChecks = [
    () => buildHerdrSeatPlacement({ space: 'sp1', folder: '', argv: labeled, baseTabName: '#42', tabs: [tabWithPane] }),
    () => buildHerdrSeatPlacement({ space: 'sp1', folder: '/tmp/bad\0dir', argv: labeled, baseTabName: '#42', tabs: [tabWithPane] }),
    () => executeHerdrSeatPlacement({ ...splitPlacement, space: 'bad space' } as typeof splitPlacement, { env: ok.env }),
    () => executeHerdrSeatPlacement({ ...splitPlacement, machine: '--bad' } as typeof splitPlacement, { env: ok.env }),
    () => executeHerdrSeatPlacement(splitPlacement, { env: { PATH: root } }),
  ];
  for (const call of notSentChecks) {
    const err = failure(call);
    expect([err.program, HERDR_APP_NOT_SENT.has(err.reason)]).toEqual(['hc', true]);
  }

  // withPendingTabPlacements increments paneCount until herdr-app ls reflects the adopted terminal, then stops double-counting.
  const pending = new Map<string, Set<string>>();
  recordPendingTabPlacement(pending, splitPlacement, { space: 'sp1', tab: 'tb1', terminal: 't21' });
  const twoPaneTab: HerdrAppTab = { id: 'tb1', name: '#42', active: true, paneCount: 2, terminals: [
    { terminal: 't1', pane: 'p1', name: null, status: null, app: null },
    { terminal: 't2', pane: 'p2', name: null, status: null, app: null },
  ] };
  const mergedPending = withPendingTabPlacements([twoPaneTab], pending);
  expect(mergedPending[0]!.paneCount).toBe(3);
  expect(planHerdrPlacement({ tabs: mergedPending, baseTabName: '#42' })).toEqual({ action: 'tab.new', name: '#42 2' });
  const adoptedTab: HerdrAppTab = { ...twoPaneTab, paneCount: 3, terminals: [...twoPaneTab.terminals, { terminal: 't21', pane: 'p3', name: null, status: null, app: null }] };
  expect(withPendingTabPlacements([adoptedTab], pending)[0]!.paneCount).toBe(3);
});

test.skipIf(process.platform === 'win32' || Bun.which('hc') === null)('real hc: executeHerdrSeatPlacement starts an existing-tab split with hc get cwd equal to the requested worktree', () => {
  const root = tmpWorkspace('hc-real-split'); roots.push(root);
  const primary = join(root, 'primary');
  const worktree = join(root, 'worktree');
  const cfg = join(root, 'cfg');
  const data = join(root, 'data');
  const state = join(root, 'state');
  const runtime = join(root, 'run');
  for (const dir of [primary, worktree, cfg, data, state, runtime]) mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    ZDOTDIR: root,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HC_SOCKET: join(root, 'core.sock'),
    HC_SESSION: `rh-split-test-${process.pid}-${Date.now()}`,
    XDG_CONFIG_HOME: cfg,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
  };
  try {
    // Start a worker terminal in the primary checkout (the P1 trigger setup).
    const parentRun = spawnSync('hc', [
      'run', '--json', '--bg', '--keep', '--no-parent', '--cwd', primary,
      '--label', 'herdr.space=sp1', '--label', 'herdr.tab=tb1',
      '--', '/bin/sh', '-c', 'sleep 30',
    ], { env, encoding: 'utf8' });
    expect(parentRun.status, parentRun.stderr).toBe(0);
    const parentAddr = (JSON.parse(parentRun.stdout) as { address: string }).address;

    const pwdOut = join(root, 'pwd.txt');
    const tidOut = join(root, 'tid.txt');
    const workerTab: HerdrAppTab = {
      id: 'tb1', name: '#3494', active: true, paneCount: 1,
      terminals: [{ terminal: parentAddr, pane: 'p1', name: null, status: null, app: null }],
    };
    const placement = buildHerdrSeatPlacement({
      space: 'sp1',
      folder: worktree,
      baseTabName: 'PR#3497',
      tabs: [workerTab],
      preferredTerminals: [parentAddr],
      argv: ['/bin/sh', '-c', 'hc label --json -- "$HC_TERMINAL_ID" repo-harness.seat=gatekeeper repo-harness.repository=1 >/dev/null && pwd > "$1" && printf "%s" "$HC_TERMINAL_ID" > "$2"', 'sh', pwdOut, tidOut],
    });
    expect(placement.command).toBe('hc.run');

    // Run from inside the primary-checkout parent terminal (HC_TERMINAL_ID set) to verify --no-parent + worktree cwd.
    const placed = executeHerdrSeatPlacement(placement, { env: { ...env, HC_TERMINAL_ID: parentAddr, HC_TERMINAL_SOCKET: env.HC_SOCKET } });
    expect(placed).toMatchObject({ space: 'sp1', tab: 'tb1' });
    const createdAddr = String(placed.terminal);
    // Synchronize on the real hc process finishing instead of sleeping.
    const waited = spawnSync('hc', ['wait', '--json', '--timeout', '10', '--', createdAddr], { env, encoding: 'utf8' });
    expect(waited.status, waited.stderr).toBe(0);

    // hc get --json reports cwd === worktree (NOT primary!), keep === true, parent === null, and both herdr + self-labeled repo-harness labels.
    const inspected = hcGet(createdAddr, { env });
    expect(realpathSync(inspected.cwd!)).toBe(realpathSync(worktree));
    expect(inspected.labels).toMatchObject({
      'herdr.space': 'sp1',
      'herdr.tab': 'tb1',
      'repo-harness.seat': 'gatekeeper',
      'repo-harness.repository': '1',
    });
    const rawGet = JSON.parse(spawnSync('hc', ['get', '--json', '--', createdAddr], { env, encoding: 'utf8' }).stdout) as { keep: boolean; parent: string | null; die_with_parent: boolean };
    expect(rawGet).toMatchObject({ keep: true, parent: null, die_with_parent: false });
    expect(realpathSync(readFileSync(pwdOut, 'utf8').trim())).toBe(realpathSync(worktree));
    expect(readFileSync(tidOut, 'utf8')).toBe(createdAddr);
  } finally {
    spawnSync('hc', ['server', 'stop'], { env, encoding: 'utf8' });
  }
});

test.skipIf(process.platform === 'win32' || Bun.which('hc') === null)('real hc: boardHostPorts.liveChildParents keeps a parent with a live die_with_parent child and ignores --outlive-parent and finished children', () => {
  const root = tmpWorkspace('hc-real-children'); roots.push(root);
  const cfg = join(root, 'cfg');
  const data = join(root, 'data');
  const state = join(root, 'state');
  const runtime = join(root, 'run');
  for (const dir of [cfg, data, state, runtime]) mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    ZDOTDIR: root,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HC_SOCKET: join(root, 'core.sock'),
    HC_SESSION: `rh-children-test-${process.pid}-${Date.now()}`,
    XDG_CONFIG_HOME: cfg,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
  };
  const hcRunRaw = (args: readonly string[]) => {
    const res = spawnSync('hc', ['run', '--json', '--bg', ...args], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    return (JSON.parse(res.stdout) as { address: string }).address;
  };
  try {
    const parentKeep = hcRunRaw(['--no-parent', '--', '/bin/sh', '-c', 'sleep 30']);
    const parentFree = hcRunRaw(['--no-parent', '--', '/bin/sh', '-c', 'sleep 30']);
    // Unlabeled live child without --outlive-parent (die_with_parent: true) keeps parentKeep.
    hcRunRaw(['--parent', parentKeep, '--', '/bin/sh', '-c', 'sleep 30']);
    // Live child with --outlive-parent (die_with_parent: false) and finished child do not keep parentFree.
    hcRunRaw(['--parent', parentFree, '--outlive-parent', '--', '/bin/sh', '-c', 'sleep 30']);
    const finishedChild = hcRunRaw(['--parent', parentFree, '--', '/bin/sh', '-c', 'true']);
    const waited = spawnSync('hc', ['wait', '--json', '--timeout', '10', '--', finishedChild], { env, encoding: 'utf8' });
    expect(waited.status, waited.stderr).toBe(0);

    expect(boardHostPorts({ env }).liveChildParents([parentKeep, parentFree]))
      .toEqual({ status: 'observed', parents: new Set([parentKeep]) });

    // Also verify real `hc connect` batch listing for seats, watchers, and capacity inventory on the same isolated core.
    const seatAddr = hcRunRaw([
      '--no-parent',
      '--label', 'repo-harness.repository=1186405141',
      '--label', 'repo-harness.seat=worker-opus-high',
      '--label', 'repo-harness.issue=4051',
      '--', '/bin/sh', '-c', 'sleep 30',
    ]);
    const watcherAddr = hcRunRaw([
      '--no-parent',
      '--label', 'repo-harness.service=attention',
      '--label', 'repo-harness.repository=1186405141',
      '--label', 'repo-harness.parent=4045',
      '--', '/bin/sh', '-c', 'sleep 30',
    ]);
    expect(hcListTerminals({ [RH_LABEL.repository]: '1186405141' }, { env }).map(row => row.address).sort())
      .toEqual([seatAddr, watcherAddr].sort());
    const seats = boardHostPorts({ env }).seatTerminals('1186405141');
    expect(seats.status === 'observed' && seats.terminals.map(row => [row.address, row.labels.seat, row.labels.issue]))
      .toEqual([[seatAddr, 'worker-opus-high', '4051']]);
    const watchers = attentionHostPorts({ env }).watchers({ repository: 1186405141, parent: 4045 });
    expect(watchers.status === 'observed' && watchers.watchers.map(row => [row.address, row.repository, row.parent]))
      .toEqual([[watcherAddr, '1186405141', '4045']]);
    const capacity = hcReadCapacityObservation({ env }, [], () => new Map());
    expect(capacity?.local_inventory_complete).toBe(true);
    expect(capacity?.workers).toMatchObject([{ machine: null, issue: '4051' }]);
  } finally {
    spawnSync('hc', ['server', 'stop'], { env, encoding: 'utf8' });
  }
});

posixTest('server status: the core id and version are read; a bad version, a missing core id or an hc error fail', async () => {
  const STATUS = { core: { id: 'c-1', name: 'host' }, finished: 0, holder: null, holders: [], installed_by: null, live: 2, pid: 9, uptime_ms: 5, version: '0.1.17' };
  const ok = fake('ok', STATUS);
  expect(await hcServerStatusAsync({ env: ok.env })).toEqual({ version: '0.1.17', core: { id: 'c-1', name: 'host' }, live: 2, finished: 0 });
  expect(ok.argv()).toEqual(['server', 'status', '--json']);
  for (const invalid of [{ version: '0.1' }, { version: 'v0.1.17' }, { core: { id: '', name: 'host' } }, { core: null }, { live: -1 }]) {
    expect((await asyncFailure(() => hcServerStatusAsync({ env: fake('ok', { ...STATUS, ...invalid }).env }))).reason).toBe('invalid_response');
  }
  expect((await asyncFailure(() => hcServerStatusAsync({ env: fake('hc-error').env }))).kind).toBe('not_found');
});

posixTest('events: snapshot, heartbeat, missed and event; close resolves, and a bad line or a throwing onItem stops the stream', async () => {
  const terminals = [TERMINAL, { ...TERMINAL, address: 'mini-cf/t11' }, { address: 'lab/odd?terminal', labels: null }];
  const lines = [JSON.stringify({ channel: null, seq: 3, terminals }),
    JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { seq: 3 } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'missed', params: { seq: 9, terminals } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq: 9, terminal: 'mini-cf/t11', type: 'turn', data: { state: 'blocked', turn: 3 } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { terminal: 'lab/odd?terminal', type: null, data: 9 } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq: 10, terminal: 't4', type: 'turn', data: { state: 'idle', turn: 3 } } }),
    // hc sends foreground data null when no process is in the foreground.
    JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq: 11, terminal: 't4', type: 'foreground', data: null } })].join('\n');
  const stream = fake('stream', lines);
  const items: HcStreamItem[] = [];
  let ready!: () => void;
  const received = new Promise<void>(resolve => { ready = resolve; });
  const events = hcEvents(RH_NOTIFY_LABELS, item => { items.push(item); if (items.length === 4) ready(); }, { env: stream.env });
  await received;
  events.close();
  await events.done;
  expect(items.filter(item => item.type !== 'event').map(item => item.terminals.map(row => row.address))).toEqual([['t4'], ['t4']]);
  expect(items.map(item => item.type === 'event' ? [item.type, item.seq, item.event, item.data] : [item.type, item.seq, item.terminals[0]!.labels]))
    .toEqual([['snapshot', 3, { 'repo-harness.role': 'notify-relay' }], ['missed', 9, { 'repo-harness.role': 'notify-relay' }],
      ['event', 10, 'turn', { state: 'idle', turn: 3 }], ['event', 11, 'foreground', null]]);
  expect(stream.argv()).toEqual(['events', '--json', '--label', 'repo-harness.notify=on']);

  for (const line of ['not json', JSON.stringify({ jsonrpc: '2.0', method: 'other', params: { seq: 4 } }),
    JSON.stringify({ seq: 4, terminals: [{ ...TERMINAL, address: 't1a' }] }),
    JSON.stringify({ method: 'missed', params: { seq: 4, terminals: [{ ...TERMINAL, address: 't1a' }] } }),
    JSON.stringify({ method: 'event', params: { seq: 4, terminal: 't1a', type: 'turn', data: {} } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq: 4, terminal: 't4', type: 'turn', data: null } })]) {
    const bad = hcEvents(RH_NOTIFY_LABELS, () => {}, { env: fake('stream', line).env });
    expect(await bad.done.then(() => null, (error: HerdrCoreError) => error.reason)).toBe('invalid_response');
  }
  const consumerError = new Error('consumer failed');
  const throwing = hcEvents(RH_NOTIFY_LABELS, () => { throw consumerError; }, { env: fake('stream', lines).env });
  expect(await throwing.done.then(() => null, (error: unknown) => error)).toBe(consumerError);
});

posixTest('machines: one terminal.list gives the state and the seats of each machine, and no way to reach it', async () => {
  const row = { target: 'ssh -i /secret/key user@box', via: true, id: 'c-2', version: '0.1.23' };
  const seat = { [RH_LABEL.seat]: 'worker-sol' };
  const list = {
    hidden_finished: 0,
    terminals: [
      { address: 't1', state: 'live', labels: seat },
      { address: 't2', state: 'live', labels: {} },
      { address: 't3', state: 'live', labels: { ...seat, [RH_LABEL.service]: 'attention' } },
      { address: 'mini/t1', state: 'live', labels: seat },
      { address: 'mini/t2', state: 'finished', labels: seat },
    ],
    machines: [
      { ...row, name: 'mini', host: 'mac-mini', state: 'connected' },
      { ...row, name: 'box', host: 'build-box', state: 'unreachable', since_ms: 5, why: 'ssh: no route' },
      { ...row, name: 'sandbox', host: 'tmp', state: 'connected', temporary: true },
    ],
  };
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: 1, result });
  const ok = fake('ok', reply(list));
  expect(await hcMachinesAsync({ env: ok.env })).toEqual({ local_seats: 1, machines: [
    { name: 'mini', host: 'mac-mini', state: 'connected', version: '0.1.23', since_ms: null, seats: 1 },
    { name: 'box', host: 'build-box', state: 'unreachable', version: '0.1.23', since_ms: 5, seats: 0 },
  ] });
  expect(ok.argv()).toEqual(['connect']);
  // The page prints the name inside a command.
  for (const change of [{ name: 'box; rm' }, { state: 'asleep' }]) {
    const invalid = fake('ok', reply({ ...list, machines: [{ ...list.machines[0], ...change }] }));
    expect((await asyncFailure(() => hcMachinesAsync({ env: invalid.env }))).reason).toBe('invalid_response');
  }
  expect((await asyncFailure(() => hcMachinesAsync({ env: fake('hc-error').env }))).kind).toBe('not_found');
  expect((await asyncFailure(() => hcMachinesAsync({ env: fake('hang').env, timeoutMs: 200 }))).reason).toBe('timeout');
  expect((await asyncFailure(() => hcMachinesAsync({ env: { PATH: '/nonexistent' } }))).reason).toBe('missing');
});

posixTest('machine load: the input stays open until the reply, and a machine without sh gets the PowerShell script', async () => {
  const root = tmpWorkspace('hc-load'); roots.push(root);
  const bin = join(root, 'bin'), log = join(root, 'calls.jsonl');
  mkdirSync(bin);
  // Like the real hc, this one drops a machine.exec whose input ends before the reply.
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
const fs = require('fs');
let text = '', answered = false;
process.stdin.on('data', chunk => {
  text += chunk;
  if (!text.includes('\\n')) return;
  const { id, params } = JSON.parse(text);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([params.on, params.argv[0]]) + '\\n');
  const out = value => ({ result: { stdout: Buffer.from(value).toString('base64'), stderr: '', code: 0, timed_out: params.on === 'slow' || (params.on === 'cold' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('cold').length === 2), truncated: false, ms: 1 } });
  const reply = params.on === 'gone' ? { error: { code: -32000, message: 'no line', data: { kind: 'unavailable' } } }
    : params.argv[0] === 'powershell' ? out('system windows,8,71,1000,400,5000,2000\\r\\n')
    : params.on === 'win' ? { error: { code: -32000, message: 'cannot start sh', data: { kind: 'spawn_failed' } } }
    : out(params.on === 'git-win' ? '' : 'system linux\\ncores 4\\n');
  setTimeout(() => { answered = true; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n'); }, 50);
});
process.stdin.on('end', () => process.exit(answered ? 0 : 7));
`);
  chmodSync(join(bin, 'hc'), 0o755);
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:/bin:/usr/bin` };
  expect(await hcMachineLoadAsync('box', { env })).toEqual({ cores: 4, cpu_percent: null, memory: null, disk: null });
  expect((await hcMachineLoadAsync('win', { env })).cpu_percent).toBe(71);
  expect((await hcMachineLoadAsync('git-win', { env })).cpu_percent).toBe(71);
  // The first script after a pause can give no answer in time.
  expect((await hcMachineLoadAsync('cold', { env })).cores).toBe(4);
  expect((await asyncFailure(() => hcMachineLoadAsync('gone', { env }))).kind).toBe('unavailable');
  expect((await asyncFailure(() => hcMachineLoadAsync('slow', { env }))).reason).toBe('timeout');
  expect((await asyncFailure(() => hcMachineLoadAsync('box; rm', { env }))).reason).toBe('invalid_address');
  expect(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])).toEqual([
    ['box', 'sh'], ['win', 'sh'], ['win', 'powershell'], ['git-win', 'sh'], ['git-win', 'powershell'], ['cold', 'sh'], ['cold', 'sh'], ['gone', 'sh'], ['slow', 'sh'], ['slow', 'sh'],
  ]);
});

posixTest('machines reader: a name that Herdr gives to another host, or drops, does not keep the load of the old machine', async () => {
  const root = tmpWorkspace('hc-rebind'); roots.push(root);
  const bin = join(root, 'bin'), list = join(root, 'list.json'), load = join(root, 'load.json');
  mkdirSync(bin);
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
const fs = require('fs');
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
process.stdin.once('data', chunk => {
  const { id, method } = JSON.parse(String(chunk));
  const reply = result => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...result }) + '\\n'); process.exit(0); };
  if (method === 'terminal.list') return reply({ result: { terminals: [], machines: read(${JSON.stringify(list)}).map(host => ({ name: 'mini', host, state: 'connected', version: '0.1.23' })) } });
  const { cores, ms } = read(${JSON.stringify(load)});
  setTimeout(() => reply(cores === null ? { error: { code: -32000, message: 'no line', data: { kind: 'unavailable' } } }
    : { result: { stdout: Buffer.from('system linux\\ncores ' + cores + '\\n').toString('base64'), stderr: '', code: 0, timed_out: false } }), ms);
});
`);
  chmodSync(join(bin, 'hc'), 0o755);
  const set = (hosts: readonly string[], cores: number | null, ms = 0) => {
    writeFileSync(list, JSON.stringify(hosts)); writeFileSync(load, JSON.stringify({ cores, ms }));
  };
  const reader = createMachinesReader({ PATH: `${bin}:/bin:/usr/bin` });
  const shown = async () => {
    const { herdr } = await reader.report();
    return herdr.state === 'ready' ? herdr.machines.map(machine => [machine.host, machine.load?.cores ?? null]) : herdr.state;
  };
  set(['a'], 16);
  expect(await shown()).toEqual([['a', null]]);
  const [one, two] = await Promise.all([reader.load('mini'), reader.load('mini')]);
  expect(one).toBe(two);
  expect(await shown()).toEqual([['a', 16]]);
  // A reading that fails keeps the one before it.
  set(['a'], null);
  expect((await reader.load('mini')).reading).toBeNull();
  expect(await shown()).toEqual([['a', 16]]);

  // The name goes to host b, and b gives no load.
  set(['b'], null);
  expect(await shown()).toEqual([['b', null]]);
  expect((await reader.load('mini')).reading).toBeNull();
  expect(await shown()).toEqual([['b', null]]);

  // A late answer of host b comes after the name went to host c: c does not join that read or get its load.
  set(['b'], 8, 1_500);
  const late = reader.load('mini');
  await Bun.sleep(500);
  set(['c'], 4);
  expect(await shown()).toEqual([['c', null]]);
  expect((await reader.load('mini')).reading?.cores).toBe(4);
  expect((await late).reading?.cores).toBe(8);
  expect(await shown()).toEqual([['c', 4]]);

  // The machine goes away and comes back while a read runs: the new one does not join that read or get its load.
  set(['c'], 8, 1_500);
  const before = reader.load('mini');
  await Bun.sleep(500);
  set([], 2);
  expect(await shown()).toEqual([]);
  set(['c'], 2);
  expect(await shown()).toEqual([['c', null]]);
  expect((await reader.load('mini')).reading?.cores).toBe(2);
  expect((await before).reading?.cores).toBe(8);
  expect(await shown()).toEqual([['c', 2]]);
});
