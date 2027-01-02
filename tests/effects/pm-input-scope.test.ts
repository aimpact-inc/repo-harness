import { unregisterTestRepo } from '../helpers/unregister-repo';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPmDisplayScopeReader, createPmWakeScopeReader, verifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import { verifiedPmProject } from '../../src/effects/board/pm-project-identity';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { hostConfigRepositoryKey } from '../../src/effects/git/repository-identity';
import { resolveGitCommonDirectory } from '../../src/effects/git/common-directory';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { repoHarnessHome } from '../../src/effects/repo-harness-home';
import { readPmWorkWakeClaims } from '../../src/effects/board/mailbox-service';
import { recordVerifiedWorkerStart, readLifecycleIndex } from '../../src/effects/board/board-snapshot/lifecycle-index';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { decodeBoard } from '../../src/core/board/board-snapshot/board';
import type { BoardV1 } from '../../src/core/board/board-contract';
import board1474 from '../fixtures/board/board-1474.json';

test.skipIf(process.platform === 'win32')('verified project scope retains exact ordered Brain config; changed order or checkout revokes it', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pm-scope-')));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.REPO_HARNESS_HOME;
  try {
    const path = join(home, 'project');
    mkdirSync(path);
    gitExecFileSync(['init', '-q', path], { env });
    gitExecFileSync(['-C', path, 'remote', 'add', 'origin', 'https://github.com/example/pm.git'], { env });
    mkdirSync(join(path, '.ai', 'harness'), { recursive: true });
    writeFileSync(join(path, '.ai', 'harness', 'policy.json'), JSON.stringify({ version: 1 }));
    expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);
    expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);
    const registration_id = repoHarnessRepoIdFor(path);
    const repoKey = hostConfigRepositoryKey(resolveGitCommonDirectory(path, undefined, undefined, env));
    const dir = join(repoHarnessHome(env), 'repos', repoKey);
    mkdirSync(dir, { recursive: true });
    const brains = [{ harness: 'pi', model: 'example/model' }, { harness: 'claude', model: 'test-model' }];
    const pm = { repository_database_id: 101, repository: 'example/pm', pm_id: 'pm', bot_id: null, brains };
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ pm }));
    env.REPO_HARNESS_GH_BIN = join(home, 'gh');
    writeFileSync(env.REPO_HARNESS_GH_BIN, `#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='api --hostname github.com repos/example/pm'||process.env.GH_REPO)process.exit(1); console.log(JSON.stringify({id:101,full_name:'example/pm',default_branch:'main'}));\n`, { mode: 0o755 });
    env.GH_REPO = 'example/foreign';
    const signal = new AbortController().signal;
    const accepted = await verifiedPmInputScope(registration_id, env, signal);
    expect(accepted).not.toBeNull();
    expect(accepted?.brains).toEqual(brains);
    expect(accepted?.registration_id).toBe(registration_id);
    expect(accepted?.checkout).toBe(path);
    expect(accepted?.github).toBe('example/pm');
    expect(accepted?.withCurrent(scope => scope.repo_key)).toBe(repoKey);
    writeFileSync(config, JSON.stringify({ pm: { ...pm, brains: [...brains].reverse() } }));
    expect(accepted?.withCurrent(() => 'old')).toBeNull();
    const changed = await verifiedPmInputScope(registration_id, env, signal);
    expect(changed?.brains).toEqual([...brains].reverse());
    expect(changed?.scope.config_revision).not.toBe(accepted?.scope.config_revision);
    const observation = () => verifiedPmProject(registration_id, env, signal, undefined,
      (_project, _revision, _generation, read) => read(), 'display');
    const writableDisplay = await observation();
    expect(await writableDisplay?.readObservationCurrent(() => true)).toBe(true);
    expect(writableDisplay?.withCurrent(() => { throw Error('display admitted action'); })).toBeNull();
    expect(unregisterTestRepo(path, { env })).toBe(true);
    expect(await writableDisplay?.readObservationCurrent(() => true)).toBeNull();
    expect(await observation()).toBeNull();
    const before = readFileSync(config, 'utf8');
    const projected = await createPmDisplayScopeReader(env)(registration_id, signal, (_scope, metadata) => Object.keys(metadata).sort());
    expect(projected).toBeNull();
    expect(await verifiedPmInputScope(registration_id, env, signal)).toBeNull();
    expect(readFileSync(config, 'utf8')).toBe(before);
    expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);

    gitExecFileSync(['-C', path, 'remote', 'set-url', 'origin', 'https://github.com/example/other.git'], { env });
    expect(changed?.withCurrent(() => 'old')).toBeNull();
    expect(await verifiedPmInputScope(registration_id, env, signal)).toBeNull();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('display joins only overlapping exact scope observations, never a fresh authority read or a completed result', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pm-display-')));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.REPO_HARNESS_HOME;
  const signal = () => new AbortController().signal;
  const log = join(home, 'provider-calls');
  const gate = join(home, 'provider-gate');
  const fail = join(home, 'provider-fail');
  const outstanding: Promise<unknown>[] = [];
  const store = new MailboxStore(':memory:');
  const calls = () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').filter(Boolean) : [];
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('fixture provider did not reach expected barrier');
      await Bun.sleep(10);
    }
  };
  try {
    const project = (parent: string, owner: string, databaseId: number) => {
      const path = join(home,parent,'same-name');
      mkdirSync(path,{recursive:true});
      gitExecFileSync(['init','-q',path],{env});
      const origin = `https://github.com/${owner}/same-name.git`;
      gitExecFileSync(['-C',path,'remote','add','origin',origin],{env});
      mkdirSync(join(path,'.ai','harness'),{recursive:true});
      writeFileSync(join(path,'.ai','harness','policy.json'),JSON.stringify({version:1}));
      expect(registerRepoHarnessRepo(path,'manual',{env}).registered).toBe(true);
      expect(registerRepoHarnessRepo(path, 'manual', {env}).registered).toBe(true);
      const id=repoHarnessRepoIdFor(path), repoKey=hostConfigRepositoryKey(resolveGitCommonDirectory(path,undefined,undefined,env));
      const dir=join(repoHarnessHome(env),'repos',repoKey);
      mkdirSync(dir,{recursive:true});
      const pm={repository_database_id:databaseId,repository:`${owner}/same-name`,pm_id:'pm',bot_id:null,brains:[{harness:'pi',model:'example/model'}]};
      const config=join(dir,'config.json');
      writeFileSync(config,JSON.stringify({pm}));
      return {id,path,config,pm};
    };
    const a=project('a','alpha',101), b=project('b','beta',202);
    env.REPO_HARNESS_GH_BIN=join(home,'gh');
    writeFileSync(env.REPO_HARNESS_GH_BIN,`#!${process.execPath}
import {appendFileSync,existsSync} from 'node:fs';
const args=process.argv.slice(2), repo=args[3]?.slice(6);
if(args.slice(0,3).join(' ')!=='api --hostname github.com'||!['alpha/same-name','beta/same-name'].includes(repo)||process.env.GH_REPO)process.exit(1);
appendFileSync(${JSON.stringify(log)},repo+'\\n');
while(!existsSync(${JSON.stringify(gate)}))await Bun.sleep(10);
if(existsSync(${JSON.stringify(fail)}))process.exit(1);
console.log(JSON.stringify({id:repo.startsWith('alpha/')?101:202,full_name:repo,default_branch:'main'}));
`,{mode:0o755});
    // Only independently verified admission scopes can seed the fixture.
    writeFileSync(gate,'ready');
    const [seedA,seedB]=await Promise.all([verifiedPmInputScope(a.id,env,signal()),verifiedPmInputScope(b.id,env,signal())]);
    const idA=randomUUID(), idB=randomUUID(), now=new Date().toISOString();
    expect(seedA?.withCurrent(scope=>store.acceptPmInput(scope,idA,JSON.stringify({text:'A only',quotes:[]}),now))?.request_id).toBe(idA);
    expect(seedB?.withCurrent(scope=>store.acceptPmInput(scope,idB,JSON.stringify({text:'B only',quotes:[]}),now))?.request_id).toBe(idB);
    expect(calls().sort()).toEqual(['alpha/same-name','beta/same-name']);
    rmSync(gate);
    rmSync(log);
    const display=createPmDisplayScopeReader(env);
    const read=(id: string, signal: AbortSignal)=>display(id,signal,scope=>({
      thread:store.readPmThread(scope,null,id), approvals:store.listPmApprovals(scope),
    }));
    const left=read(a.id,signal()), duplicate=read(a.id,signal()), other=read(b.id,signal());
    // The authority path must call gh even while a display observation is in flight.
    const fresh=verifiedPmInputScope(a.id,env,signal());
    outstanding.push(left,duplicate,other,fresh);
    await waitFor(()=>calls().length>=3);
    writeFileSync(gate,'ready');
    const [first,second,different,authority]=await Promise.all([left,duplicate,other,fresh]);
    expect(calls().sort()).toEqual(['alpha/same-name','alpha/same-name','beta/same-name']);
    expect(first?.thread.repository_id).toBe('101');
    expect(second?.thread.repository_id).toBe('101');
    expect(different?.thread.repository_id).toBe('202');
    expect(authority?.withCurrent(scope=>scope.repository_id)).toBe('101');
    expect(first?.thread.entries.map(entry=>entry.receipt.request_id)).toEqual([idA]);
    expect(second?.thread.entries.map(entry=>entry.receipt.request_id)).toEqual([idA]);
    expect(different?.thread.entries.map(entry=>entry.receipt.request_id)).toEqual([idB]);
    expect(first?.approvals).toEqual([]);
    expect(different?.approvals).toEqual([]);

    // After settlement no positive observation survives; provider error never returns old data.
    writeFileSync(fail,'denied');
    expect(await read(a.id,signal())).toBeNull();
    expect(calls().length).toBe(4);
    rmSync(fail);
    expect((await read(a.id,signal()))?.thread.repository_id).toBe('101');
    expect(calls().length).toBe(5);

    // Exact config change while an old observation is still running creates a new flight.
    rmSync(gate);
    const old=read(a.id,signal());
    outstanding.push(old);
    await waitFor(()=>calls().length===6);
    writeFileSync(a.config,JSON.stringify({pm:{...a.pm,brains:[{harness:'pi',model:'example/new-model'}]}}));
    const changed=read(a.id,signal());
    outstanding.push(changed);
    await waitFor(()=>calls().length===7);
    writeFileSync(gate,'ready');
    expect(await old).toBeNull();
    expect((await changed)?.thread.repository_id).toBe('101');
    expect((await changed)?.thread.entries.map(entry=>entry.receipt.request_id)).toEqual([idA]);

    // Hold the second local Git probe (after the provider completed). A
    // different-project registry mutation must finish before Git is released,
    // and the captured authorization revision must fail the final display read.
    const probeArm=join(home,'probe-arm'), probeStarted=join(home,'probe-started'), probeRelease=join(home,'probe-release');
    const actualGit=Bun.which('git')!;
    env.REPO_HARNESS_GIT_BIN=join(home,'git');
    writeFileSync(env.REPO_HARNESS_GIT_BIN,`#!${process.execPath}
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const args=process.argv.slice(2);
if(args.join(' ')===${JSON.stringify('-C '+a.path+' rev-parse --git-dir --git-common-dir')}&&existsSync(${JSON.stringify(probeArm)})&&readFileSync(${JSON.stringify(probeArm)},'utf8')==='armed'){
  writeFileSync(${JSON.stringify(probeStarted)},String(process.pid));
  while(!existsSync(${JSON.stringify(probeRelease)}))await Bun.sleep(10);
}
if(args.join(' ')===${JSON.stringify('-C '+a.path+' remote get-url origin')}&&existsSync(${JSON.stringify(probeArm)})&&readFileSync(${JSON.stringify(probeArm)},'utf8')==='origin'){
  const r=spawnSync(${JSON.stringify(actualGit)},args,{encoding:'utf8'});
  writeFileSync(${JSON.stringify(probeStarted)},String(process.pid));
  while(!existsSync(${JSON.stringify(probeRelease)}))await Bun.sleep(10);
  process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exit(r.status??1);
}
const r=spawnSync(${JSON.stringify(actualGit)},args,{stdio:'inherit'});
process.exit(r.status??1);
`,{mode:0o755});
    rmSync(gate);
    let displayed=false;
    const stale=display(a.id,signal(),()=>{displayed=true;return true;});
    outstanding.push(stale);
    await waitFor(()=>calls().length===8);
    writeFileSync(probeArm,'armed');
    writeFileSync(gate,'ready');
    try {
      await waitFor(()=>existsSync(probeStarted));
      // This cannot progress in the same event loop if the display probe
      // incorrectly uses a synchronous Git child under the registry lock.
      const probePid=Number(readFileSync(probeStarted,'utf8'));
      expect(process.kill(probePid,0)).toBe(true);
      expect(unregisterTestRepo(b.path, {env})).toBe(true);
      expect(process.kill(probePid,0)).toBe(true);
      expect(existsSync(probeRelease)).toBe(false);
      expect(displayed).toBe(false);
    } finally { writeFileSync(probeRelease,'release'); }
    expect(await stale).toBeNull();
    expect(displayed).toBe(false);
    // A real origin probe captured matching Git output, but the checkout
    // or common directory is replaced at the same path before its completion.
    for (const [index,target] of [join(a.path,'.git'),a.path].entries()) {
      rmSync(gate);rmSync(probeArm);rmSync(probeStarted);rmSync(probeRelease);
      let observedReplacement=false;
      const swapped=display(a.id,signal(),()=>{observedReplacement=true;return true;});
      outstanding.push(swapped);
      await waitFor(()=>calls().length===9+index);
      writeFileSync(probeArm,'origin');writeFileSync(gate,'ready');
      try {
        await waitFor(()=>existsSync(probeStarted));
        const backup=join(home,'original-'+index);
        renameSync(target,backup);
        cpSync(backup,target,{recursive:true});
      } finally { writeFileSync(probeRelease,'release'); }
      expect(await swapped).toBeNull();
      expect(observedReplacement).toBe(false);
    }
    delete env.REPO_HARNESS_GIT_BIN;

    // A malformed/repurposed origin after provider admission must not
    // become a view or cause an extra provider lookup.
    rmSync(gate);
    const moved=read(a.id,signal());
    outstanding.push(moved);
    await waitFor(()=>calls().length===11);
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','file:///not-github'],{env});
    writeFileSync(gate,'ready');
    expect(await moved).toBeNull();
    expect(await read(a.id,signal())).toBeNull();
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','https://github.com/alpha/same-name.git'],{env});

    // Unregister ends both display and admission for this exact project.
    // Re-registering later preserves the stored conversation, not the old grant.
    expect(unregisterTestRepo(a.path, {env})).toBe(true);
    expect(await read(a.id,signal())).toBeNull();
    expect(authority?.withCurrent(()=>true)).toBeNull();
    expect(await verifiedPmInputScope(a.id,env,signal())).toBeNull();
    const readOnlyWake=createPmWakeScopeReader(env);
    expect(await readOnlyWake(a.id,signal(),()=>true)).toBeNull();
    expect(registerRepoHarnessRepo(a.path, 'manual', {env}).registered).toBe(true);
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','https://github.com/beta/same-name.git'],{env});
    expect(await read(a.id,signal())).toBeNull();
    expect(calls().length).toBe(11);

    // Actual Board wake helper now uses the same read-only observation, not
    // the independently verified write scope. Seed through real admission.
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','https://github.com/alpha/same-name.git'],{env});
    const admitted=await verifiedPmInputScope(a.id,env,signal());
    expect(admitted?.withCurrent(scope=>store.activatePmInbox(scope))).toBe(true);
    const assignmentId=randomUUID(),sessionId=randomUUID();
    const worker=admitted?.withCurrent(scope=>store.registerAssignment({repository_id:scope.repository_id,
      role:'worker',thread_id:'issue:1475',assignment_id:assignmentId,session_id:sessionId,host:'codex',
      native_session_id:sessionId,hc_address:'t2',created_at:new Date().toISOString()},randomUUID()));
    expect(worker).not.toBeNull();
    const original=decodeBoard(board1474),pr=original.pull_requests.find(row=>row.number===1491)!;
    if(original.execution.status!=='observed')throw Error('fixture execution');
    const github='alpha/same-name',claim=`https://github.com/${github}/issues/1475#issuecomment-1`;
    const observedBoard:BoardV1={...original,repository:github,observed_at:new Date().toISOString(),
      parent:{...original.parent,url:`https://github.com/${github}/issues/1474`},
      items:original.items.map(item=>item.number===1475?{...item,claim:{status:'active',url:claim,created_at:original.observed_at,role:'writer',bundle:null,branch:pr.head_ref},
        writer_completion:{pr:pr.number,head_sha:pr.head_sha,branch:pr.head_ref}}:item),
      pull_requests:original.pull_requests.map(row=>row.number===1491?{...row,url:`https://github.com/${github}/pull/${row.number}`}:row),
      execution:{status:'observed',terminals:original.execution.terminals.map(row=>row.address==='t2'?{
        ...row,seat_status:'observed',seat:'worker-a',issue:1475,pr:null,branch:pr.head_ref,state:'live'}:row)}};
    const claims=(repositoryId='101',root=a.path)=>readPmWorkWakeClaims(store,display,a.id,repositoryId,root,observedBoard,signal(),()=>false,env);
    expect(await claims()).toEqual([claim]);
    expect(readLifecycleIndex(101,env)).toBeNull();
    const receipt=sha256Prefixed('worker-start:'+assignmentId);
    expect(recordVerifiedWorkerStart(101,{kind:'seat.lifecycle',phase:'started',seat:'worker-a',terminal:null,issues:[1475],pr:null,model:null,duration_ms:null,transcript_path:null,start_receipt:{id:receipt,runtime:'codex'}},env,new Date(Date.parse(observedBoard.observed_at)-1000))).toBe('recorded');
    const wrongBranch:BoardV1={...observedBoard,execution:{status:'observed',terminals:observedBoard.execution.status==='observed'
      ?observedBoard.execution.terminals.map(row=>row.address==='t2'?{...row,branch:'another-branch'}:row):[]}};
    expect(await readPmWorkWakeClaims(store,display,a.id,'101',a.path,wrongBranch,signal(),()=>false,env)).toEqual([]);
    expect(readLifecycleIndex(101,env)).toMatchObject([{phase:'started',pr:null}]);
    expect(await claims()).toEqual([claim]);
    expect(await claims()).toEqual([claim]);
    expect(readLifecycleIndex(101,env)).toMatchObject([{phase:'started',pr:null},{phase:'linked',pr:1491,start_receipt:{id:receipt}}]);
    // Production wake path still requires write access for this exact live claim.
    const wakeReader = createPmWakeScopeReader(env);
    expect(unregisterTestRepo(a.path, {env})).toBe(true);
    const beforeBlockedWake = calls().length;
    expect(await readPmWorkWakeClaims(store,wakeReader,a.id,'101',a.path,observedBoard,signal(),()=>false)).toEqual([]);
    expect(calls().length).toBe(beforeBlockedWake);
    expect(registerRepoHarnessRepo(a.path, 'manual', {env}).registered).toBe(true);
    expect(await claims('202')).toEqual([]);
    expect(await claims('101',b.path)).toEqual([]);
    const resumed = await verifiedPmInputScope(a.id,env,signal());
    expect(resumed?.withCurrent(scope=>store.readPmThread(scope,null).entries.map(entry=>entry.receipt.request_id))).toEqual([idA]);

    // Hold actual Board wake verification after the provider read. While its
    // Git process is still awaiting release, mutate the other project.
    env.REPO_HARNESS_GIT_BIN=join(home,'git');
    for(const path of [gate,probeArm,probeStarted,probeRelease])if(existsSync(path))rmSync(path);
    const beforeWake=calls().length;
    const waitingClaims=claims();outstanding.push(waitingClaims);
    await waitFor(()=>calls().length===beforeWake+1);
    writeFileSync(probeArm,'armed');writeFileSync(gate,'ready');
    try{
      await waitFor(()=>existsSync(probeStarted));
      const pid=Number(readFileSync(probeStarted,'utf8'));
      expect(process.kill(pid,0)).toBe(true);
      expect(registerRepoHarnessRepo(b.path, 'manual', {env}).registered).toBe(true);
      expect(process.kill(pid,0)).toBe(true);
    }finally{writeFileSync(probeRelease,'release');}
    expect(await waitingClaims).toEqual([]);
    delete env.REPO_HARNESS_GIT_BIN;
    expect(await claims()).toEqual([claim]);
    const freshAfter=await verifiedPmInputScope(a.id,env,signal());
    expect(freshAfter?.withCurrent(scope=>store.readPmThread(scope,null).entries.map(entry=>entry.receipt.request_id))).toEqual([idA]);

    // An already independently verified strict scope can observe local facts
    // without another provider read and without waiting for Git under the
    // mutation lock. The final authority still uses its original strict path.
    const beforeStrictRead=calls().length;
    expect(await freshAfter?.readObservationCurrent(scope=>store.readPmThread(scope,null).entries.map(entry=>entry.receipt.request_id))).toEqual([idA]);
    expect(calls().length).toBe(beforeStrictRead);
    // Obtain the strict scope with the fixture Git binary already configured;
    // then hold its next async read, not its initial provider verification.
    env.REPO_HARNESS_GIT_BIN=join(home,'git');
    for(const path of [probeArm,probeStarted,probeRelease])if(existsSync(path))rmSync(path);
    const strict=await verifiedPmInputScope(a.id,env,signal());
    expect(strict).not.toBeNull();
    const strictCalls=calls().length;
    writeFileSync(probeArm,'armed');
    let strictObserved=false;
    const strictRead=strict!.readObservationCurrent(()=>{strictObserved=true;return true;});
    outstanding.push(strictRead);
    try{
      await waitFor(()=>existsSync(probeStarted));
      const pid=Number(readFileSync(probeStarted,'utf8'));
      expect(process.kill(pid,0)).toBe(true);
      expect(unregisterTestRepo(b.path, {env})).toBe(true);
      expect(process.kill(pid,0)).toBe(true);
    }finally{writeFileSync(probeRelease,'release');}
    expect(await strictRead).toBeNull();
    expect(strictObserved).toBe(false);
    expect(calls().length).toBe(strictCalls);
    delete env.REPO_HARNESS_GIT_BIN;
    expect(strict?.withCurrent(()=>true)).toBeNull();
    expect(registerRepoHarnessRepo(b.path, 'manual', {env}).registered).toBe(true);
    const exact=await verifiedPmInputScope(a.id,env,signal());
    expect(exact).not.toBeNull();
    const beforeConfig=readFileSync(a.config,'utf8');
    writeFileSync(a.config,beforeConfig+' ');
    expect(await exact?.readObservationCurrent(()=>true)).toBeNull();
    writeFileSync(a.config,beforeConfig);
    expect(await exact?.readObservationCurrent(()=>true)).toBe(true);
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','file:///not-github'],{env});
    expect(await exact?.readObservationCurrent(()=>true)).toBeNull();
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','https://github.com/alpha/same-name.git'],{env});
    const directoryBackup=join(home,'strict-read-original-git');
    renameSync(join(a.path,'.git'),directoryBackup);
    cpSync(directoryBackup,join(a.path,'.git'),{recursive:true});
    expect(await exact?.readObservationCurrent(()=>true)).toBeNull();

    // Only wake hints may reuse a successful identity observation. A separate
    // display or admission must still perform the actual provider read.
    let clock=0;
    const wake=createPmWakeScopeReader(env,()=>clock);
    const hint=(id:string)=>wake(id,signal(),scope=>scope.repository_id);
    const beforeCache=calls().length;
    expect(await Promise.all([hint(a.id),hint(a.id),hint(b.id)])).toEqual(['101','101','202']);
    expect(calls().length).toBe(beforeCache+2);
    expect(await hint(a.id)).toBe('101');
    expect(await hint(b.id)).toBe('202');
    expect(calls().length).toBe(beforeCache+2);
    writeFileSync(fail,'denied');
    expect(await verifiedPmInputScope(a.id,env,signal())).toBeNull();
    expect(await read(a.id,signal())).toBeNull();
    expect(calls().length).toBe(beforeCache+4);
    expect(await hint(a.id)).toBe('101'); // observation only, no write callback
    clock=15_001;
    expect(await hint(a.id)).toBeNull();
    expect(await hint(a.id)).toBeNull();
    expect(calls().length).toBe(beforeCache+6); // errors are never retained
    rmSync(fail);
    expect(await hint(a.id)).toBe('101');
    writeFileSync(a.config,JSON.stringify({pm:{...a.pm,brains:[{harness:'pi',model:'example/another-model'}]}}));
    expect(await hint(a.id)).toBe('101');
    expect(calls().length).toBe(beforeCache+8);
    const backup=join(home,'wake-cache-original');
    renameSync(a.path,backup);
    cpSync(backup,a.path,{recursive:true});
    expect(await hint(a.id)).toBe('101');
    expect(calls().length).toBe(beforeCache+9);
    expect(unregisterTestRepo(a.path, {env})).toBe(true);
    expect(await hint(a.id)).toBeNull();
    expect(calls().length).toBe(beforeCache+9);
    expect(registerRepoHarnessRepo(a.path, 'manual', {env}).registered).toBe(true);
    expect(await hint(a.id)).toBe('101');
    expect(calls().length).toBe(beforeCache+10);
    gitExecFileSync(['-C',a.path,'remote','set-url','origin','https://github.com/example/different.git'],{env});
    expect(await hint(a.id)).toBeNull();
    expect(calls().length).toBe(beforeCache+10);


  } finally {
    // Release every synthetic provider if an assertion fails before the barrier.
    writeFileSync(gate,'ready');
    await Promise.allSettled(outstanding);
    store.close();
    rmSync(home,{recursive:true,force:true});
  }
},60_000);
