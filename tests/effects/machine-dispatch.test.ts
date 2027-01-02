import { afterAll, describe, expect, test } from 'bun:test';
import { rmSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { rankMachines, type MachineCandidate } from '../../src/core/board/seats-dispatch/machine-choice';
import { join } from 'node:path';
import { registeredReposFixture, writeRegistry, git } from '../helpers/registered-repos';
import { registeredCheckout, originRepository, spaceForCheckout, dispatchOnMachine, type MachineDispatchInput, type MachineDispatchPorts } from '../../src/effects/board/seats-dispatch/machine-dispatch';
import { hcMachineExecAsync, HerdrCoreError, type HcMachineRun } from '../../src/effects/terminal/herdr-core';
import { initGitRepo, run, tmpWorkspace } from '../helpers/repo-fixture';

const GIB = 1024 ** 3;
const load = (freeMemory: number, extra: { cpu?: number; freeDisk?: number } = {}) => ({
  cores: 8, cpu_percent: extra.cpu ?? 10,
  memory: { total_bytes: 64 * GIB, used_bytes: (64 - freeMemory) * GIB },
  disk: { total_bytes: 1000 * GIB, used_bytes: (1000 - (extra.freeDisk ?? 500)) * GIB },
});
const candidate = (name: string | null, value: MachineCandidate['load'], refusal: string | null = null): MachineCandidate => ({ name, load: value, refusal });

describe('machine ranking', () => {
  test('of the other machines the most free memory goes first, a busy CPU goes last, and a tight or unread machine is out', () => {
    const { ranked, excluded } = rankMachines([
      candidate(null, load(10)), candidate('big', load(40)), candidate('busy', load(60, { cpu: 95 })),
      candidate('tight', load(3)), candidate('full', load(50, { freeDisk: 5 })), candidate('silent', null), candidate('off', null, 'it is unreachable'),
    ]);
    expect(ranked).toEqual([null, 'big', 'busy']);
    expect(excluded.map(entry => entry.name)).toEqual(['tight', 'full', 'silent', 'off']);
  });

  test('this machine goes first while it has room, whatever the others have free', () => {
    expect(rankMachines([candidate('a', load(60)), candidate(null, load(10, { cpu: 99 }))]).ranked).toEqual([null, 'a']);
    expect(rankMachines([candidate('a', load(40)), candidate(null, load(3))]).ranked).toEqual(['a']);
  });
});

const CLAIM = 'https://github.com/o/r/issues/7#issuecomment-1';
const ok = (text: string, rest: Record<string, unknown> = {}): HcMachineRun =>
  ({ code: 0, stderr: '', stdout: `welcome back\n${JSON.stringify({ kind: 'repo-harness.dispatch-result', text, repository: 'o/r', machine: 'box', ready: [], started: [], ...rest })}\n` });
const READY = ok('#7 ready on worker-a: route\n', { checkout: '/home/p/r', ready: [7] });
const STARTED = ok('#7 started on worker-a: route\n', { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] });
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
    const { calls, result } = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: ok('#7 started on worker-a: route\n', { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }], space: 's4' }) } }, space: 's4' });
    expect(result).toEqual({ machine: 'box', text: '#7 started on worker-a: route', started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] });
    const rh = ['rh', 'board', 'dispatch', '--parent', '5', '--issues', '7', '--as-machine', 'box', '--repository', 'o/r', '--json'];
    expect(calls.map(call => call.argv.slice(3))).toEqual([[...rh, '--dry-run'], [...rh, '--space', JSON.stringify({ checkout: '/home/p/r', id: 's4' })]]);
  });

  test('a dry run starts nothing, and a seat that Herdr.app cannot show says so', async () => {
    const dry = await dispatch({ machine: 'box', dry_run: true, answers: { box: { plan: READY } } });
    expect(dry.calls).toHaveLength(1);
    expect(dry.result).toMatchObject({ machine: 'box', started: [] });
    const hidden = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: STARTED } } });
    expect((hidden.result as { text: string }).text).toContain('does not show the seat');
    const replaced = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: STARTED } }, space: 's4' });
    expect(replaced.calls).toHaveLength(2);
    expect(replaced.result).toMatchObject({ machine: 'box', started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] });
    expect((replaced.result as { text: string }).text).toContain('does not show the seat');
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

  test('auto keeps the unit here while this machine can take it, and else asks the others in turn', async () => {
    const answers = { big: { plan: refused('no seat is free') }, mid: { plan: ok('#7 ready on worker-a: route\n', { machine: 'mid', checkout: '/home/p/r', ready: [7] }), start: ok('#7 started on worker-a: route\n', { machine: 'mid', ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] }) } };
    const next = await dispatch({ machine: 'auto', answers, localRefusal: 'no seat is free', free: { big: 50, mid: 30, local: 10 } });
    expect(next.calls.map(call => call.name)).toEqual(['big', 'mid', 'mid']);
    expect(next.result).toMatchObject({ machine: 'mid' });
    const here = await dispatch({ machine: 'auto', answers, free: { big: 50, mid: 30, local: 10 } });
    expect(here).toEqual({ calls: [], result: { machine: null } });
    const none = await dispatch({ machine: 'auto', answers: { big: answers.big }, localRefusal: 'quota used up' });
    expect((none.result as Error).message).toMatch(/nothing was started.*off: it is unreachable.*this machine: quota used up.*big: no seat is free/u);
  });

  test('an eligible local unit does not depend on remote topology', async () => {
    expect(await dispatchOnMachine({
      repo_root: root, machine: 'auto', issues: [7], args: [], dry_run: false, localRefusal: async () => null,
      ports: { load: async () => load(20), machines: async () => { throw new Error('remote topology unavailable'); } },
    })).toEqual({ machine: null });
  });

  test('a ready-looking text or mismatched dry-run receipt never starts a unit', async () => {
    for (const rest of [{}, { ready: [8] }, { ready: [7], repository: 'other/repo' }, { ready: [7], machine: 'wrong' }, { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }] }]) {
      const result = await dispatch({ machine: 'box', answers: { box: { plan: ok('#7 ready on worker-a', { checkout: '/home/p/r', ...rest }) } } });
      expect(result.calls).toHaveLength(1);
      expect(result.result).toBeInstanceOf(Error);
    }
  });

  test('a start receipt must identify the exact machine, repository, unit and issue claim, not merely valid JSON', async () => {
    for (const rest of [
      { ready: [7], started: [] },
      { ready: [7], started: [{ issue: 8, seat: 'worker-a', claim_url: CLAIM }] },
      { ready: [7], started: [{ issue: 7, seat: 'reviewer', claim_url: CLAIM }] },
      { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: 'https://github.com/o/r/issues/8#issuecomment-1' }] },
      { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: 'https://github.com/other/repo/issues/7#issuecomment-1' }] },
      { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }], machine: 'another' },
      { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }], repository: 'other/repo' },
      { ready: [7], started: [{ issue: 7, seat: 'worker-a', claim_url: CLAIM }, { issue: 7, seat: 'worker-a', claim_url: CLAIM }] },
    ]) {
      const lost = await dispatch({ machine: 'auto', answers: { box: { plan: READY, start: ok('#7 started on worker-a', rest) }, next: { plan: READY, start: STARTED } }, free: { box: 50, next: 40, local: 1 } });
      expect((lost.result as Error).message).toContain('launch_unknown on box');
      expect(lost.calls.map(call => call.name)).toEqual(['box', 'box']);
    }
  });

  test('a lost answer after the start request is unknown, not a refusal', async () => {
    const ended = (code: number, stderr = '', stdout = ''): HcMachineRun => ({ code, stdout, stderr });
    for (const start of [new HerdrCoreError('hc', 'timeout'), new Error('transport interrupted'), ended(143), ended(1, 'Killed: 9\n'), ended(1, '{"message":"unrelated shell output"}\n'), refused('ambiguous failure'), ended(0, '', 'no result')]) {
      const lost = await dispatch({ machine: 'auto', answers: { box: { plan: READY, start }, next: { plan: READY, start: STARTED } }, free: { box: 50, next: 40, local: 1 } });
      expect((lost.result as Error).message).toContain('launch_unknown on box');
      expect(lost.calls.map(call => call.name)).toEqual(['box', 'box']);
    }
    const said = await dispatch({ machine: 'box', answers: { box: { plan: READY, start: ended(1, JSON.stringify({ ok: false, error: 'DispatchError', message: 'git fetch failed; nothing was started', kind: 'repo-harness.dispatch-refusal', disposition: 'not_started' })) } } });
    expect((said.result as Error).message).toBe('box: git fetch failed; nothing was started');
  });
});

(process.platform === 'win32' ? test.skip : test)('remote receiver admits only its own registered checkout; actual machine.exec never replays an unknown launch', async () => {
  const target = registeredReposFixture(join(root, 'remote'));
  const local = registeredReposFixture(join(root, 'local'));
  const make = (f: ReturnType<typeof registeredReposFixture>, folder = 'repo') => {
    const repo = join(f.root, folder); mkdirSync(repo);
    git(f, repo, 'init', '-q', '-b', 'main');
    git(f, repo, 'remote', 'add', 'origin', 'git@github.com:O/R.git');
    mkdirSync(join(repo, '.ai', 'harness'), {recursive: true});
    writeFileSync(join(repo, '.ai', 'harness', 'policy.json'), '{}');
    writeRegistry(f, [repo]);
    return repo;
  };
  const here = make(local), there = make(target);
  expect(originRepository(there, {...target.env, GIT_DIR: join(here,'.git')})).toBe('o/r');
  expect(registeredCheckout('o/r', target.env)).toBe(there);
  expect(registeredCheckout('o/r', local.env)).toBe(here);
  const oldSpace = JSON.stringify({ checkout: there, id: 'space-a' });
  expect(spaceForCheckout(oldSpace, registeredCheckout('o/r', target.env))).toBe('space-a');
  const replacement = make(target, 'replacement');
  expect(registeredCheckout('o/r', target.env)).toBe(replacement);
  expect(spaceForCheckout(oldSpace, registeredCheckout('o/r', target.env))).toBeNull();
  expect(spaceForCheckout(JSON.stringify({ checkout: replacement, id: 'space-b' }), replacement)).toBe('space-b');
  writeRegistry(target, [there]);
  // Explicit registration on the target is the authorization. The asking
  // machine's registration is never substituted for a missing remote one.
  writeRegistry(target, []);
  expect(() => registeredCheckout('o/r', target.env)).toThrow('no readable registered checkout');
  expect(registeredCheckout('o/r', local.env)).toBe(here);
  const bin = join(root,'mock-hc'); mkdirSync(bin); const log=join(bin,'calls.jsonl');
  const module = join(import.meta.dir,'../../src/effects/board/seats-dispatch/machine-dispatch.ts');
  const env = {HOME:local.env.HOME, PATH: `${bin}:/usr/bin:/bin`, REPO_HARNESS_HOME: local.env.REPO_HARNESS_HOME, CF_ACCESS_CLIENT_SECRET:'fixture-secret-never-wire'};
  const targetEnv = { HOME: target.env.HOME, REPO_HARNESS_HOME:target.env.REPO_HARNESS_HOME, PATH:'/usr/bin:/bin', GIT_CONFIG_NOSYSTEM:'1' };
  writeFileSync(join(bin,'hc'), `#!${process.execPath}
import {registeredCheckout} from ${JSON.stringify(module)};
import {appendFileSync} from 'node:fs';
let data='';
process.stdin.on('data',chunk=>{
 data+=chunk;
 if(!data.includes('\\n'))return;
 const req=JSON.parse(data);
 appendFileSync(${JSON.stringify(log)},JSON.stringify(req)+'\\n');
 const argv=req.params.argv;
 let code=0,stdout='',stderr='';
 try {
   const checkout=registeredCheckout(argv[argv.indexOf('--repository')+1],${JSON.stringify(targetEnv)});
   if(argv.includes('--dry-run')) stdout=JSON.stringify({kind:'repo-harness.dispatch-result',text:'#7 ready on worker-a: route\\n',started:[],ready:[7],repository:argv[argv.indexOf('--repository')+1],machine:argv[argv.indexOf('--as-machine')+1],checkout});
   else {code=1;stderr=JSON.stringify({message:'unrelated shell output after possible start'});}
 }catch(e){code=1;stderr=JSON.stringify({ok:false,error:'DispatchError',message:e.message,kind:'repo-harness.dispatch-refusal',disposition:'not_started'});}
 const val={code,stdout:Buffer.from(stdout).toString('base64'),stderr:Buffer.from(stderr).toString('base64'),timed_out:false,truncated:false,ms:1};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:val})+'\\n');
});
process.stdin.on('end',()=>process.exit(0));
`,{mode:0o755});
  chmodSync(join(bin,'hc'),0o755);
  const ports: MachineDispatchPorts={machines:async()=>({local_seats:0,machines:[machine('box'),machine('next')]}),
    load:async name=> load(name===null?1:name==='box'?50:40), exec:(name,argv,t)=>hcMachineExecAsync(name,argv,t,{env}),space:()=>null};
  const input:MachineDispatchInput={repo_root:here,machine:'box',issues:[7],args:['--parent','5','--issues','7'],dry_run:false,localRefusal:async()=>null,env,ports};
  await expect(dispatchOnMachine(input)).rejects.toThrow('no readable registered checkout');
  const calls=()=>readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(calls().map(call=>[call.method,call.params.on,call.params.argv.includes('--dry-run')])).toEqual([['machine.exec','box',true]]);
  writeRegistry(target, [there]);
  await expect(dispatchOnMachine({...input,machine:'auto'})).rejects.toThrow('launch_unknown on box');
  expect(calls().map(call=>[call.method,call.params.on,call.params.argv.includes('--dry-run')])).toEqual([['machine.exec','box',true],['machine.exec','box',true],['machine.exec','box',false]]);
  expect(readFileSync(log,'utf8')).not.toContain('fixture-secret-never-wire');
});
