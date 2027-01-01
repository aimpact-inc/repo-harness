import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import {expect,test} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {Database} from 'bun:sqlite';
import {MailboxStore} from '../../src/effects/board/mailbox-store';
import {previewLegacyPmCutover,attestLegacyPmCutover} from '../../src/effects/board/pm-cutover';
import {verifiedPmInputScope} from '../../src/effects/board/pm-input-scope';
import {gitExecFileSync} from '../../src/effects/git/runner';
import {hostConfigRepositoryKey} from '../../src/effects/git/repository-identity';
import {resolveGitCommonDirectory} from '../../src/effects/git/common-directory';
import {registerRepoHarnessRepo,repoHarnessRepoIdFor,setRepoHarnessAccessMode} from '../../src/effects/repo-registry';
import {repoHarnessHome} from '../../src/effects/repo-harness-home';
import {operatorStateDir} from '../../src/effects/operator/write-audit';
import {readLegacyPmHistoryEvidence} from '../../src/effects/operator/legacy-pm-history';
import {orchestratorInputPath} from '../../src/effects/board/seats-dispatch/orchestrator-input';
import {askQuestionStorePath} from '../../src/effects/board/attention-inbox/ask-question';
import {createAskQuestion,renderAskQuestionMailBody,ASK_QUESTION_STORE_PROTOCOL,ASK_QUESTION_STORE_KIND} from '../../src/core/board/attention-inbox/ask-question';
import {decodePmCutoverPreview,decodePmCutoverReceipt} from '../../src/core/board/pm-input-result';
import {createPmSupervisorClient} from '../../src/effects/operator/pm-supervisor-client';
import {performOperatorPm} from '../../src/cli/commands/operator-actions';
import {startMailboxService} from '../../src/effects/board/mailbox-service';
import {mailboxServicePaths} from '../../src/effects/board/mailbox-paths';
import {readSupervisorKey} from '../../src/effects/board/supervisor-start';
import {mailboxClientRequestAsync} from '../../src/effects/board/mailbox-client';

const at='2027-01-01T00:00:00.000Z';
async function fixture(){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'rh-pm-cutover-')));
  const env={...process.env,HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};
  activateFreshAuditFixture(env);
  const repo=join(home,'project'),repository_id=String(810_000_000+Math.floor(Math.random()*80_000_000));
  const identity={seat:'orchestrator' as const,repository:repository_id};
  const ownerPath=orchestratorInputPath(identity);
  const ownerDir=dirname(ownerPath);
  mkdirSync(ownerDir,{recursive:true});
  const cleanup=()=>{rmSync(home,{recursive:true,force:true});rmSync(dirname(ownerDir),{recursive:true,force:true});};
  try{
    mkdirSync(repo);gitExecFileSync(['init','-q',repo],{env});
    gitExecFileSync(['-C',repo,'remote','add','origin','https://github.com/example/pm.git'],{env});
    mkdirSync(join(repo,'.ai','harness'),{recursive:true});writeFileSync(join(repo,'.ai','harness','policy.json'),'{"version":1}');
    expect(registerRepoHarnessRepo(repo,'manual',{env}).registered).toBe(true);
    expect(setRepoHarnessAccessMode(repo,'read_write',{env}).registered).toBe(true);
    const registration=repoHarnessRepoIdFor(repo),key=hostConfigRepositoryKey(resolveGitCommonDirectory(repo,undefined,undefined,env));
    const config=join(repoHarnessHome(env),'repos',key,'config.json');
    mkdirSync(dirname(config),{recursive:true});
    const pm={repository_database_id:Number(repository_id),repository:'example/pm',pm_id:'pm',bot_id:null,brains:[{harness:'pi',model:'fixture/model'}]};
    writeFileSync(config,JSON.stringify({pm}));
    const gh=join(home,'gh');writeFileSync(gh,`#!${process.execPath}\nconsole.log(JSON.stringify({id:${repository_id},full_name:'example/pm',default_branch:'main'}));\n`,{mode:0o755});
    const runtimeEnv={...env,REPO_HARNESS_GH_BIN:gh};
    const verify=async()=>{const project=await verifiedPmInputScope(registration,runtimeEnv,new AbortController().signal);if(!project)throw new Error('fixture scope');return project;};
    const project=await verify();
    const database=mailboxServicePaths(runtimeEnv).databasePath;mkdirSync(dirname(database),{recursive:true});
    const store=new MailboxStore(database);
    const id=randomUUID(),old=store.registerAssignment({repository_id,thread_id:'orchestrator',role:'orchestrator',assignment_id:id,session_id:'legacy-session',
      host:'claude',native_session_id:'native-old',hc_address:'t5',created_at:at},'old-key-digest');
    const worker=store.registerAssignment({repository_id,thread_id:'issue:1',role:'worker',assignment_id:randomUUID(),session_id:'worker',
      host:null,native_session_id:null,hc_address:null,created_at:at},'worker-key');
    store.insertMessage({message_id:'old-history',sender_assignment_id:worker.assignment_id,sender_session_id:worker.session_id!,recipient:{...old,session_id:old.session_id!},purpose:'report',body:'retained report',created_at:at});
    store.setMessageState('old-history','processed');
    let quiet=true;
    const context={store,project,env:runtimeEnv,quiescent:()=>quiet,historyEvidence:()=>readLegacyPmHistoryEvidence(project,runtimeEnv)};
    const historyPath=join(operatorStateDir(runtimeEnv),'pm-chat',registration,'example__pm','turns.json');
    mkdirSync(dirname(historyPath),{recursive:true});
    return {context,store,project,verify,env:runtimeEnv,repo,registration,repository_id,database,old,worker,ownerPath,historyPath,config,pm,
      quiet(value:boolean){quiet=value;},close(){try{store.close();}catch{}cleanup();}};
  }catch(error){cleanup();throw error;}
}

test('released v1 migration permits only explicit attested retirement; exact durable receipt survives reopen',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-cutover-v1-')),path=join(home,'old.sqlite');
  try{
    const old=new Database(path);old.exec(readFileSync(new URL('../fixtures/mailbox-v1.sql',import.meta.url),'utf8'));
    old.exec(`INSERT INTO assignments VALUES ('worker-a','101','issue:1','worker','worker-session','active','worker-key',NULL,NULL,NULL,'${at}');
      INSERT INTO assignments VALUES ('pm-a','101','orchestrator','orchestrator','pm-session','active','pm-key',NULL,NULL,NULL,'${at}');
      INSERT INTO messages VALUES (1,'m1','worker-a','worker-session','101','orchestrator','orchestrator','pm-a','pm-session','report','old history','processed','${at}');
      INSERT INTO wakes VALUES ('w1','m1',1,'101','orchestrator','orchestrator','pm-a','pm-session','closed','native',NULL,'submitted',0,NULL,NULL,'${at}');
      INSERT INTO business_actions VALUES ('relaunch:pm-a','completed');`);
    const tables=['wakes','business_actions','execution_slots'];
    const before=tables.map(table=>old.query(`SELECT * FROM ${table}`).all());old.close();
    const scope={repository_id:'101',pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)};
    const store=new MailboxStore(path),id=randomUUID();
    expect(store.activatePmInbox(scope)).toBe(false);
    const preview=store.previewPmCutover(scope,()=>true,()=> 'synthetic-cleared');
    expect(preview.reason).toBe('ready');
    const receipt=store.attestPmCutover(scope,id,preview.preview_sha256!,()=>true,()=> 'synthetic-cleared');
    expect(receipt).toMatchObject({state:'owner_attested'});store.close();
    const reopened=new MailboxStore(path);
    expect(reopened.readPmCutover(scope,id,preview.preview_sha256!)).toEqual(receipt);
    expect(reopened.attestPmCutover(scope,id,preview.preview_sha256!,()=>false,()=>null)).toEqual(receipt);
    expect(reopened.listAllMessages()).toMatchObject([{message_id:'m1',state:'processed',body:'old history'}]);
    expect(reopened.findActiveAssignment('101','issue:1','worker')?.assignment_id).toBe('worker-a');
    expect(reopened.findActiveAssignment('101','orchestrator','orchestrator')).toBeNull();reopened.close();
    const after=new Database(path);expect(tables.map(table=>after.query(`SELECT * FROM ${table}`).all())).toEqual(before);after.close();
  }finally{rmSync(home,{recursive:true,force:true});}
});

test.skipIf(process.platform==='win32')('exact owner cutover refuses changed scope/binding/input, open questions, pending mail and restart; keeps every prior row and exact replay',async()=>{
  const f=await fixture();const operation=randomUUID();
  try{
    const read=()=>decodePmCutoverPreview(previewLegacyPmCutover(f.context))!;
    const original=read();expect(original.reason).toBe('ready');expect(original.preview_sha256).not.toBeNull();
    expect(f.store.pmInbox(f.repository_id)).toBeNull();
    const apply=(digest=original.preview_sha256!)=>attestLegacyPmCutover(f.context,operation,digest);
    expect(apply('sha256:'+'f'.repeat(64))).toBeNull();
    f.quiet(false);expect(read().reason).toBe('restart_in_flight');expect(apply()).toBeNull();f.quiet(true);
    const next=f.store.insertMessage({message_id:'unread',sender_assignment_id:f.worker.assignment_id,sender_session_id:f.worker.session_id!,recipient:{...f.old,session_id:f.old.session_id!},purpose:'report',body:'unread',created_at:at});
    expect(next.state).toBe('queued');expect(read().reason).toBe('legacy_records_pending');expect(apply()).toBeNull();
    f.store.setMessageState('unread','processed');
    writeFileSync(f.ownerPath,'{broken');expect(read().reason).toBe('legacy_input_pending_or_unknown');expect(apply()).toBeNull();
    const input={protocol:1,session_id:'legacy-session',sequence:1,check:{hc_address:'t5',working_turn:1,pending_owner_input:'present',open_interaction:'none'}};
    writeFileSync(f.ownerPath,JSON.stringify(input));expect(read().reason).toBe('legacy_input_pending_or_unknown');
    writeFileSync(f.ownerPath,JSON.stringify({...input,check:{...input.check,pending_owner_input:'unknown'}}));expect(read().reason).toBe('legacy_input_pending_or_unknown');
    writeFileSync(f.ownerPath,JSON.stringify({...input,check:{...input.check,pending_owner_input:'none'}}));
    expect(read().reason).toBe('ready');expect(apply()).toBeNull(); // exact input evidence changed
    const questionPath=askQuestionStorePath(f.env);mkdirSync(dirname(questionPath),{recursive:true});
    const q=createAskQuestion({question_id:'q-old',repository_id:f.repository_id,thread_id:'issue:1',issue:1,question:'old pending owner question',boundary:'ordinary',choices:[],created_at:at});
    const questionBytes=JSON.stringify({protocol:ASK_QUESTION_STORE_PROTOCOL,kind:ASK_QUESTION_STORE_KIND,questions:[q]});
    writeFileSync(questionPath,questionBytes);expect(read().reason).toBe('legacy_input_pending_or_unknown');expect(apply()).toBeNull();
    expect(readFileSync(questionPath,'utf8')).toBe(questionBytes);
    const answered={...q,state:'answered' as const,answer:{source:'pane' as const,value:'yes',answered_at:at},void_refusal:'mail_scope_denied',
      layers:{...q.layers,actions:q.layers.actions.map(a=>({...a,state:'completed' as const}))}};
    const questions=(value:unknown)=>writeFileSync(questionPath,JSON.stringify({protocol:ASK_QUESTION_STORE_PROTOCOL,kind:ASK_QUESTION_STORE_KIND,questions:[value]}));
    questions(answered);expect(read().reason).toBe('legacy_input_pending_or_unknown'); // missing canonical report
    questions({...answered,layers:{...answered.layers,message:{...answered.layers.message,message_id:'old-history'}}});
    expect(read().reason).toBe('legacy_input_pending_or_unknown'); // stale report identity/body
    questions(answered);
    f.store.insertMessage({message_id:q.layers.message.message_id,sender_assignment_id:f.worker.assignment_id,sender_session_id:f.worker.session_id!,
      recipient:{...f.old,session_id:f.old.session_id!},purpose:'report',body:renderAskQuestionMailBody(q),created_at:at});
    expect(read().reason).toBe('legacy_records_pending');
    f.store.setMessageState(q.layers.message.message_id,'processed');
    questions({...answered,layers:{...answered.layers,wake:{...answered.layers.wake,submission_unknown:true}}});
    expect(read().reason).toBe('legacy_input_pending_or_unknown');
    questions(answered); // old void refusal and stale display remain; actual exact report terminal, no unknown action
    expect(read().reason).toBe('ready');
    const answeredBytes=readFileSync(questionPath,'utf8');

    const turn={turn_id:randomUUID(),at,source:'typed',quotes:[],prompt:'old owner request',state:'running',reply:'',tool:null,changes:[]};
    writeFileSync(f.historyPath,JSON.stringify([turn]));expect(read().reason).toBe('legacy_input_pending_or_unknown');
    writeFileSync(f.historyPath,JSON.stringify([{...turn,state:'failed',effect_status:'unknown'}]));expect(read().reason).toBe('legacy_input_pending_or_unknown');
    const historyBytes=JSON.stringify([{...turn,state:'completed'}, {...turn,turn_id:randomUUID(),source:'note',quotes:[{id:'N1',title:'Old attempted note'}],state:'failed'}]);writeFileSync(f.historyPath,historyBytes);
    const ready=read();expect(ready.reason).toBe('ready');
    writeFileSync(f.historyPath,JSON.stringify([{...turn,state:'completed'}]));
    expect(apply(ready.preview_sha256!)).toBeNull();
    expect(f.store.readPmMailboxRoute(f.project.scope).legacy_recovery_pending).toBeUndefined();
    writeFileSync(f.historyPath,historyBytes);
    writeFileSync(f.config,JSON.stringify({pm:{...f.pm,brains:[{harness:'pi',model:'fixture/second'}]}}));expect(apply(ready.preview_sha256!)).toBeNull();
    const project=await f.verify(),context={...f.context,project};
    const changed=previewLegacyPmCutover(context)!;expect(changed.preview_sha256).not.toBe(ready.preview_sha256);
    expect(attestLegacyPmCutover(context,operation,ready.preview_sha256!)).toBeNull();
    f.store.bindSession(f.old.assignment_id,'new-session');
    expect(attestLegacyPmCutover(context,operation,changed.preview_sha256!)).toBeNull();
    writeFileSync(f.ownerPath,JSON.stringify({...input,session_id:'new-session',check:{...input.check,pending_owner_input:'none'}}));
    const current=previewLegacyPmCutover(context)!;expect(current.reason).toBe('ready');
    const raw=new Database(f.database);
    const before=raw.query('SELECT * FROM messages ORDER BY seq').all();
    expect(f.store.findActiveSeatByBindingDigest('old-key-digest')).not.toBeNull();
    const receipt=decodePmCutoverReceipt(attestLegacyPmCutover(context,operation,current.preview_sha256!))!;
    expect(receipt).toMatchObject({state:'owner_attested',request_id:operation,preview_sha256:current.preview_sha256});
    expect(raw.query('SELECT * FROM messages ORDER BY seq').all()).toEqual(before);
    expect(raw.query("SELECT status,binding_key_digest FROM assignments WHERE assignment_id=?").get(f.old.assignment_id)).toEqual({status:'replaced',binding_key_digest:null});raw.close();
    expect(f.store.findActiveSeatByBindingDigest('old-key-digest')).toBeNull();
    expect(f.store.readPmMailboxRoute(project.scope).state).toBe('logical_active');
    expect(f.store.readPmCutover(project.scope,operation,current.preview_sha256!)).toEqual(receipt);
    expect(attestLegacyPmCutover(context,operation,current.preview_sha256!)).toEqual(receipt);
    expect(attestLegacyPmCutover(context,randomUUID(),current.preview_sha256!)).toBeNull();
    expect(f.store.readPmCutover({...project.scope,repo_key:'other'},operation,current.preview_sha256!)).toBeNull();
    expect(f.store.readPmCutover(project.scope,operation,changed.preview_sha256!)).toBeNull();
    expect(()=>f.store.registerAssignment({repository_id:f.repository_id,thread_id:'orchestrator',role:'orchestrator',assignment_id:randomUUID(),session_id:'stale',host:null,native_session_id:null,hc_address:null,created_at:at},'new-key')).toThrow('mail_pm_route_conflict');
    expect(readFileSync(f.historyPath,'utf8')).toBe(historyBytes);
    expect(readFileSync(questionPath,'utf8')).toBe(answeredBytes);
    expect(f.store.readPmMailboxRoute(project.scope).legacy_recovery_pending).toBe(true);
    expect(readLegacyPmHistoryEvidence(project,f.env)?.state).toBe('present');
    rmSync(f.historyPath); // isolated historical fixture; absence alone is NOT a recovery receipt
    expect(f.store.readPmMailboxRoute(project.scope).legacy_recovery_pending).toBe(true);
    expect(f.store.readPmCutover(project.scope,operation,current.preview_sha256!)).toEqual(receipt);
  }finally{f.close();}
});

test.skipIf(process.platform==='win32')('actual operator CLI audit reconciles only the exact durable owner receipt through injected transport',async()=>{
  const f=await fixture();
  try{
    const calls:string[]=[];
    const client=createPmSupervisorClient({env:f.env,cliArgv:[],async request(request){
      calls.push(String(request.op));expect(request.registration_id).toBe(f.registration);
      if(request.op==='pm_cutover_preview')return {ok:true,result:previewLegacyPmCutover(f.context)};
      if(request.op==='pm_cutover_attest'){
        expect(request.attest_exited_and_cleared).toBe(true);
        const receipt=attestLegacyPmCutover(f.context,String(request.request_id),String(request.preview_sha256));
        return receipt?{ok:false,error:'mailbox_client_timeout'}:{ok:false,error:'pm_cutover_refused'};
      }
      if(request.op==='pm_cutover_status')return {ok:true,result:f.store.readPmCutover(f.project.scope,String(request.request_id),String(request.preview_sha256))};
      return {ok:false,error:'mail_request_invalid'};
    }});
    const ports={env:f.env,cwd:f.repo,client};
    const preview=decodePmCutoverPreview((await performOperatorPm({action:'cutover-preview'},ports)).body)!;
    expect(preview.reason).toBe('ready');
    const command={action:'cutover' as const,previewSha256:preview.preview_sha256!,operationId:randomUUID(),attest:true};
    await expect(performOperatorPm({...command,attest:false},ports)).rejects.toThrow('pm_cutover_attestation_invalid');
    expect((await performOperatorPm(command,ports)).status).toBe(409);
    const result=await performOperatorPm(command,ports);
    expect(result).toMatchObject({status:200,body:{state:'owner_attested',request_id:command.operationId}});
    expect(await performOperatorPm(command,ports)).toEqual(result);
    expect(calls).toEqual(['pm_cutover_preview','pm_cutover_attest','pm_cutover_status']);
    expect((await performOperatorPm({...command,previewSha256:'sha256:'+'a'.repeat(64)},ports)).status).toBe(409);
    expect((await performOperatorPm({...command,operationId:randomUUID()},ports)).status).toBe(409);
    expect(calls.filter(op=>op==='pm_cutover_attest')).toHaveLength(2); // foreign request refused, no second durable write
  }finally{f.close();}
});

test.skipIf(process.platform==='win32')('actual operator CLI, authenticated Supervisor request, exact lost response receipt without a second cutover',async()=>{
  const f=await fixture();let service:Awaited<ReturnType<typeof startMailboxService>>|undefined;
  try{
    f.store.close();
    service=await startMailboxService(f.env,{legacyPmRestartQuiescent:()=>true,readLegacyPmHistoryEvidence});
    const key=readSupervisorKey(f.env)!;expect(key).not.toBeNull();
    let attests=0;
    const client=createPmSupervisorClient({env:f.env,cliArgv:[],async request(request){
      const result=await mailboxClientRequestAsync(f.env,key,request);
      if(request.op==='pm_cutover_attest'&&attests++===0){expect(result.ok).toBe(true);return {ok:false,error:'mailbox_client_timeout'};}
      return result;
    }});
    const ports={env:f.env,cwd:f.repo,client};
    const preview=decodePmCutoverPreview((await performOperatorPm({action:'cutover-preview'},ports)).body)!;
    expect(preview.reason).toBe('ready');
    const denied=await mailboxClientRequestAsync(f.env,'wrong-key',{op:'pm_cutover_preview',registration_id:f.registration});expect(denied.ok).toBe(false);
    const command={action:'cutover' as const,previewSha256:preview.preview_sha256!,operationId:randomUUID(),attest:true};
    await expect(performOperatorPm({...command,attest:false},ports)).rejects.toThrow('pm_cutover_attestation_invalid');
    expect((await performOperatorPm(command,ports)).status).toBe(409);
    const result=await performOperatorPm(command,ports);
    expect(result).toMatchObject({status:200,body:{state:'owner_attested',request_id:command.operationId}});
    expect(await performOperatorPm(command,ports)).toEqual(result);
    expect(attests).toBe(1);
    expect((await performOperatorPm({...command,operationId:randomUUID()},ports)).status).toBe(409);
  }finally{await service?.close();f.close();}
});
