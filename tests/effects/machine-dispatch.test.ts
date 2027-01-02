import { afterAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { rankMachines, type MachineCandidate } from '../../src/core/board/seats-dispatch/machine-choice';
import { dispatchOnMachine, type MachineDispatchInput, type MachineDispatchPorts } from '../../src/effects/board/seats-dispatch/machine-dispatch';
import { HerdrCoreError, type HcMachineRun } from '../../src/effects/terminal/herdr-core';
import { initGitRepo, run, tmpWorkspace } from '../helpers/repo-fixture';

const GIB = 1024 ** 3;
const load = (freeMemory: number, extra: { cpu?: number; freeDisk?: number } = {}) => ({
  cores: 8, cpu_percent: extra.cpu ?? 10,
  memory: { total_bytes: 64 * GIB, used_bytes: (64 - freeMemory) * GIB },
  disk: { total_bytes: 1000 * GIB, used_bytes: (1000 - (extra.freeDisk ?? 500)) * GIB },
});
const candidate = (name: string | null, value: MachineCandidate['load'], refusal: string | null = null): MachineCandidate => ({ name, load: value, refusal });

describe('machine ranking', () => {
  test('the most free memory goes first, a busy CPU goes last, and a tight or unread machine is out', () => {
    const { ranked, excluded } = rankMachines([
      candidate(null, load(10)), candidate('big', load(40)), candidate('busy', load(60, { cpu: 95 })),
      candidate('tight', load(3)), candidate('full', load(50, { freeDisk: 5 })), candidate('silent', null), candidate('off', null, 'it is unreachable'),
    ]);
    expect(ranked).toEqual(['big', null, 'busy']);
    expect(excluded.map(entry => entry.name)).toEqual(['tight', 'full', 'silent', 'off']);
  });

  test('this machine keeps the work when its free memory is within 10% of the best', () => {
    expect(rankMachines([candidate('a', load(40)), candidate(null, load(37))]).ranked).toEqual([null, 'a']);
    expect(rankMachines([candidate('a', load(40)), candidate(null, load(30))]).ranked).toEqual(['a', null]);
    // A busy machine gets no such preference over a free one.
    expect(rankMachines([candidate('a', load(40)), candidate(null, load(40, { cpu: 99 }))]).ranked).toEqual(['a', null]);
  });
});

const CLAIM = 'https://github.com/o/r/issues/7#issuecomment-1';
const ok = (text: string, rest: Record<string, unknown> = {}): HcMachineRun =>
  ({ code: 0, stderr: '', stdout: `welcome back\n${JSON.stringify({ kind: 'repo-harness.dispatch-result', text, started: [], ...rest })}\n` });
const READY = ok('#7 ready on worker-a: route\n', { checkout: '/home/p/r' });
const STARTED = ok('#7 started on worker-a: route\n', { started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] });
const refused = (message: string): HcMachineRun => ({ code: 1, stdout: '', stderr: `${JSON.stringify({ ok: false, error: 'DispatchError', message })}\n` });
const machine = (name: string, state: 'connected' | 'unreachable' = 'connected') => ({ name, host: name, state, version: '0.1.23', since_ms: null, seats: 0 });

const root = tmpWorkspace('machine-dispatch');
initGitRepo(root);
run('git', ['remote', 'add', 'origin', 'git@github.com:O/R.git'], root);
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function dispatch(options: {
  readonly machine: string; readonly dry_run?: boolean; readonly localRefusal?: string | null;
  readonly answers: Readonly<Record<string, { readonly plan: HcMachineRun | Error; readonly start?: HcMachineRun | Error }>>;
  readonly free?: Readonly<Record<string, number>>; readonly space?: string | null;
}) {
  const calls: { readonly name: string; readonly argv: readonly string[] }[] = [];
  const ports: MachineDispatchPorts = {
    machines: async () => ({ local_seats: 0, machines: [...Object.keys(options.answers).map(name => machine(name)), machine('off', 'unreachable')] }),
    load: async name => load(options.free?.[name ?? 'local'] ?? 20),
    exec: async (name, argv) => {
      calls.push({ name, argv });
      const answer = argv.includes('--dry-run') ? options.answers[name]!.plan : options.answers[name]!.start!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    space: () => options.space ?? null,
  };
  const input: MachineDispatchInput = { repo_root: root, machine: options.machine, issues: [7], args: ['--parent', '5', '--issues', '7'],
    dry_run: options.dry_run === true, localRefusal: async () => options.localRefusal ?? null, ports };
  return { calls, result: await dispatchOnMachine(input).catch((error: Error) => error) };
}

describe('dispatch on another machine', () => {
  test('rh there plans first and then starts the unit in the space that shows its checkout', async () => {
    const { calls, result } = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: STARTED } }, space: 's4' });
    expect(result).toEqual({ machine: 'box', text: '#7 started on worker-a: route', started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] });
    const rh = ['rh', 'board', 'dispatch', '--parent', '5', '--issues', '7', '--as-machine', 'box', '--repository', 'o/r', '--json'];
    expect(calls.map(call => call.argv.slice(3))).toEqual([[...rh, '--dry-run'], [...rh, '--space', 's4']]);
  });

  test('a dry run starts nothing, and a seat that Herdr.app cannot show says so', async () => {
    const dry = await dispatch({ machine: 'box', dry_run: true, answers: { box: { plan: READY } } });
    expect(dry.calls).toHaveLength(1);
    expect(dry.result).toMatchObject({ machine: 'box', started: [] });
    const hidden = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: STARTED } } });
    expect((hidden.result as { text: string }).text).toContain('does not show the seat');
  });

  test('a machine that cannot take the unit starts nothing and gives the reason', async () => {
    const reason = async (plan: HcMachineRun | Error, name = 'box') => {
      const { calls, result } = await dispatch({ machine: name, answers: { box: { plan } } });
      expect(calls.length).toBeLessThan(2);
      return (result as Error).message;
    };
    expect(await reason(refused('o/r is not registered here'))).toContain('box cannot take the work: o/r is not registered here');
    expect(await reason({ code: 127, stdout: '', stderr: 'zsh: command not found: rh' })).toContain('the login shell there finds no rh');
    // The two forms of an rh without these options: 0.47, and 0.38 as read on a real machine.
    for (const stderr of ["error: unknown option '--as-machine'\n", "error: required option '--space <id>' not specified\n"]) {
      expect(await reason({ code: 1, stdout: '', stderr })).toContain('another version');
    }
    expect(await reason(ok('#7 skipped (claimed): active claim\n'))).toContain('#7 skipped (claimed)');
    expect(await reason(new HerdrCoreError('hc', 'timeout'))).toContain('no answer in time');
    expect(await reason(READY, 'off')).toContain('it is unreachable');
    expect(await reason(READY, 'nowhere')).toContain('Herdr has no machine');
  });

  test('auto takes the next machine when the best one refuses, and gives the unit back when this machine wins', async () => {
    const answers = { big: { plan: refused('no seat is free') }, mid: { plan: READY, start: STARTED } };
    const next = await dispatch({ machine: 'auto', answers, free: { big: 50, mid: 30, local: 10 } });
    expect(next.calls.map(call => call.name)).toEqual(['big', 'mid', 'mid']);
    expect(next.result).toMatchObject({ machine: 'mid' });
    expect((await dispatch({ machine: 'auto', answers, free: { big: 30, mid: 30, local: 50 } })).result).toEqual({ machine: null });
    const none = await dispatch({ machine: 'auto', answers: { big: answers.big }, localRefusal: 'quota used up' });
    expect((none.result as Error).message).toMatch(/nothing was started.*off: it is unreachable.*this machine: quota used up.*big: no seat is free/u);
  });

  test('a lost answer after the start request is unknown, not a refusal', async () => {
    const ended = (code: number, stderr = '', stdout = ''): HcMachineRun => ({ code, stdout, stderr });
    for (const start of [new HerdrCoreError('hc', 'timeout'), ended(143), ended(1, 'Killed: 9\n'), ended(0, '', 'no result')]) {
      const lost = await dispatch({ machine: 'auto', answers: { box: { plan: READY, start }, next: { plan: READY, start: STARTED } }, free: { box: 50, next: 40, local: 10 } });
      expect((lost.result as Error).message).toContain('launch_unknown on box');
      expect(lost.calls.map(call => call.name)).toEqual(['box', 'box']);
    }
    const said = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: refused('git fetch failed; nothing was started') } } });
    expect((said.result as Error).message).toBe('box: git fetch failed; nothing was started');
  });
});
