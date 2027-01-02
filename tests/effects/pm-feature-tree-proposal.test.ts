import { createHash } from 'node:crypto';
import { mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { directPmTools } from '../helpers/direct-pm-tools';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { expect,test } from 'bun:test';
import { parseFeatureTree } from '../../src/core/ci/feature-tree';
import { withStates, findFeature, featureText } from '../../src/core/operator/feature-tree-view';
import { proposeFeatureTree, readFeatureProposalSource, type FeatureProposalPorts } from '../../src/effects/operator/pm-feature-tree-proposal';
const REPO='example/project', PATH='docs/feature-tree.yaml', BASE='a'.repeat(40), TREE='b'.repeat(40), DOCS='c'.repeat(40), CANDIDATE='d'.repeat(40), NEW_TREE='e'.repeat(40), NEW_DOCS='f'.repeat(40);
const ORIGINAL=`schema: repo-harness.feature-tree/v2
needs:
  - id: manage
    name: Manage projects
    features:
      - id: switch
        name: Switch project
        story: Owner can switch registered projects.
        scenarios:
          - {id: select, name: Select, given: A is selected, when: B is selected, then: B is active}
      - {id: unused, name: Not used}
`;
const CHANGED=ORIGINAL.replace('name: Switch project','name: Switch my project');
const OWNER='Please reorganize the feature tree.';
const blob=(text:string)=>createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
function fixture() {
  let branch:string|null=null, head:string|null=null, edited='', pr=false, owner:string|null=OWNER, ordinaryMode='100644', repoId=78, failPr=false, stale=false, refUnread=false;
  const writes:{path:string;body:Readonly<Record<string,unknown>>}[]=[];
  const ports:FeatureProposalPorts={
    github:()=>REPO,repositoryId:'78',ownerInstruction:()=>owner,home:'/private-home',
    get:async ([path])=>{
      const route=path!.replace('repos/'+REPO,'');
      if(route==='')return {id:repoId,full_name:REPO,default_branch:'main'};
      if(route.startsWith('/git/matching-refs/heads/')){
        if(refUnread)return null;
        const ref=decodeURIComponent(route.slice('/git/matching-refs/heads/'.length));
        return branch===ref?[{ref:'refs/heads/'+branch,sha:head}]:[];
      }
      if(route.startsWith('/git/ref/heads/')) {
        const ref=decodeURIComponent(route.slice('/git/ref/heads/'.length));
        if(ref==='main')return {ref:'refs/heads/main',sha:stale?'1'.repeat(40):BASE};
        return branch===ref?{ref:'refs/heads/'+branch,sha:head}:null;
      }
      if(route==='/git/commits/'+BASE||route==='/git/commits/'+'1'.repeat(40))return {sha:route.split('/').at(-1),tree:TREE};
      if(route==='/git/commits/'+CANDIDATE)return {sha:CANDIDATE,tree:NEW_TREE,parents:[BASE]};
      if(route==='/git/trees/'+TREE||route==='/git/trees/'+NEW_TREE)return {truncated:false,tree:[{path:'docs',type:'tree',mode:'040000',sha:route.endsWith(TREE)?DOCS:NEW_DOCS}]};
      if(route==='/git/trees/'+DOCS||route==='/git/trees/'+NEW_DOCS){
        const contents=route.endsWith(DOCS)?ORIGINAL:edited;
        return {truncated:false,tree:[{path:'feature-tree.yaml',type:'blob',mode:ordinaryMode,sha:blob(contents)}]};
      }
      if(route.startsWith('/contents/'+PATH+'?ref=')){
        const value=route.endsWith(CANDIDATE)?edited:ORIGINAL;
        return {path:PATH,type:'file',encoding:'base64',sha:blob(value),content:Buffer.from(value).toString('base64'),size:Buffer.byteLength(value)};
      }
      if(route==='/compare/'+BASE+'...'+CANDIDATE)return {status:'ahead',files:[PATH]};
      if(route.startsWith('/pulls?'))return pr?[{url:'https://github.com/'+REPO+'/pull/42',head:CANDIDATE,head_ref:branch,head_repo:REPO,base_ref:'main',base_repo:REPO}]:[];
      throw Error('Unexpected GET '+route);
    },
    write:async (method,path,body)=>{
      expect(method).toBe('POST');
      writes.push({path,body});
      if(path.endsWith('/git/trees')){
        const entries=body.tree as Array<{path:string;content:string}>;
        expect(entries).toHaveLength(1);expect(entries[0]?.path).toBe(PATH);expect(body.base_tree).toBe(TREE);
        edited=entries[0]!.content;return {sha:NEW_TREE};
      }
      if(path.endsWith('/git/commits')){expect(body.parents).toEqual([BASE]);return {sha:CANDIDATE};}
      if(path.endsWith('/git/refs')){expect(branch).toBeNull();branch=String(body.ref).slice('refs/heads/'.length);head=String(body.sha);return {ref:body.ref,sha:head};}
      if(path.endsWith('/pulls')){expect(body.draft).toBe(true);expect(body.head).toBe(branch);expect(body.base).toBe('main');pr=true;return failPr?null:{url:'https://github.com/'+REPO+'/pull/42',head:CANDIDATE,base:'main',draft:true};}
      throw Error('Unexpected POST '+path);
    },
  };
  const request={base_commit:BASE,source_blob:blob(ORIGINAL),yaml:CHANGED,mode:'structural',why:'Make the current outcome clearer.',owner_instruction:OWNER,prune:[]};
  const signal=new AbortController().signal;
  return {ports,writes,request,signal,noOwner:()=>owner=null,wrongRepo:()=>repoId=789,symlink:()=>ordinaryMode='120000',moveMain:()=>stale=true,losePr:()=>failPr=true, unreadRef:()=>refUnread=true};
}
test('exact typed owner proposal creates only one file on a new branch and reads back an actual draft PR; replay is read-only',async()=>{
  const f=fixture();
  expect(await readFeatureProposalSource(f.ports,f.signal)).toEqual({base_commit:BASE,source_blob:blob(ORIGINAL),text:ORIGINAL});
  const result=await proposeFeatureTree(f.ports,f.request,f.signal);
  expect(result).toMatchObject({proposed:true,changed:true,base_commit:BASE,commit:CANDIDATE,pr_url:'https://github.com/'+REPO+'/pull/42'});
  expect(f.writes.map(each=>each.path)).toEqual(['/git/trees','/git/commits','/git/refs','/pulls'].map(path=>'repos/'+REPO+path));
  expect(f.writes[2]?.body.ref).toMatch(/^refs\/heads\/pm\/feature-tree-[a-f0-9]{32}$/u);
  expect(JSON.stringify(f.writes)).not.toContain(OWNER);
  expect(await proposeFeatureTree(f.ports,f.request,f.signal)).toMatchObject({proposed:true,changed:false,pr_url:'https://github.com/'+REPO+'/pull/42'});
  expect(f.writes).toHaveLength(4);
});
test('refuses non-owner, mismatching repository, symlink, stale source or semantic structural change before provider writes',async()=>{
  for(const [prepare,code] of [
    [(f:ReturnType<typeof fixture>)=>f.noOwner(),'feature_proposal_not_authorized'],
    [(f:ReturnType<typeof fixture>)=>f.wrongRepo(),'project_unverified'],
    [(f:ReturnType<typeof fixture>)=>f.symlink(),'feature_tree_unavailable'],
    [(f:ReturnType<typeof fixture>)=>f.moveMain(),'feature_tree_changed'],
    [(f:ReturnType<typeof fixture>)=>f.unreadRef(),'reconcile_required'],
  ] as const){const f=fixture();prepare(f);await expect(proposeFeatureTree(f.ports,f.request,f.signal)).rejects.toMatchObject({code});expect(f.writes).toEqual([]);}
  const f=fixture();
  await expect(proposeFeatureTree(f.ports,{...f.request,yaml:CHANGED.replace('B is active','A is active')},f.signal)).rejects.toMatchObject({code:'feature_tree_transition_invalid'});
  expect(f.writes).toEqual([]);
  await expect(proposeFeatureTree(f.ports,{...f.request,path:'src/a.ts'},f.signal)).rejects.toMatchObject({code:'feature_proposal_not_authorized'});
  expect(f.writes).toEqual([]);
});
// A named lower-case credential is not a recognizable token pattern. Use a
// harmless fixture literal and prove none of the public fields reaches a provider write.
const syntheticAssignment='password: fixture-only-value';
for (const [field, change] of [
  ['YAML', () => ({yaml:CHANGED.replace('name: Switch my project',`name: "${syntheticAssignment}"`)})],
  ['reason', () => ({why:syntheticAssignment})],
  ['prune reason', () => ({
    yaml:CHANGED.replace('      - {id: unused, name: Not used}\n',''),
    mode:'owner_direction',
    prune:[{id:'unused',reason:syntheticAssignment}],
  })],
] as const) {
  test(`refuses a lower-case credential assignment in the public ${field} before any provider write`,async()=>{
    const f=fixture();
    const outcome=await proposeFeatureTree(f.ports,{...f.request,...change()},f.signal).catch(error=>error);
    expect(f.writes).toHaveLength(0);
    expect(outcome).toMatchObject({code:'private_text'});
  });
}
test('retains legitimate public evidence links, repository paths, and a password-field requirement',async()=>{
  const f=fixture();
  const yaml=CHANGED.replace('name: Switch my project','name: The user can use a password field without exposing a secret');
  expect(await proposeFeatureTree(f.ports,{...f.request,yaml,
    why:'Update docs/feature-tree.yaml. Evidence: https://github.com/example/project/issues/42',
  },f.signal)).toMatchObject({proposed:true,changed:true});
  expect(f.writes).toHaveLength(4);
});

test('lost create-PR outcome is not retried; the same deterministic branch is reconciled read-only',async()=>{
  const f=fixture();f.losePr();
  await expect(proposeFeatureTree(f.ports,f.request,f.signal)).rejects.toMatchObject({code:'reconcile_required'});
  expect(f.writes).toHaveLength(4);
  expect(await proposeFeatureTree(f.ports,f.request,f.signal)).toMatchObject({proposed:true,changed:false,pr_url:'https://github.com/'+REPO+'/pull/42'});
  expect(f.writes).toHaveLength(4);
});
test('owner direction can prune an explicitly retired subtree; structural cannot silently remove it',async()=>{
  const f=fixture();const yaml=CHANGED.replace('      - {id: unused, name: Not used}\n','');
  await expect(proposeFeatureTree(f.ports,{...f.request,yaml},f.signal)).rejects.toMatchObject({code:'feature_tree_transition_invalid'});
  expect(f.writes).toEqual([]);
  expect(await proposeFeatureTree(f.ports,{...f.request,yaml,mode:'owner_direction',prune:[{id:'unused',reason:'Owner retired this goal.'}]},f.signal)).toMatchObject({proposed:true,changed:true});
  expect(f.writes).toHaveLength(4);
});

test('real shared PM audit admits exact typed owner proposal once and retains unknown provider outcome; mailbox cannot write',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pm-feature-audit-'));
  try {
    const env={...process.env,HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};
    activateFreshAuditFixture(env);
    let f=fixture();
    const run:DevActivityProcessRunner=async (_command,argv,options)=>{
      const route=argv[3]!;
      const value=argv[2]==='GET' ? await f.ports.get([route],options.signal??f.signal) :
        await f.ports.write('POST',route,JSON.parse(readFileSync(argv[argv.indexOf('--input')+1]!,'utf8')),'',options.signal??f.signal);
      return value===null?{ok:false,code:'timeout'}:{ok:true,stdout:JSON.stringify(value)};
    };
    const id='repo_0123456789abcdef';
    const base={
      repository_id:id,repository_database_id:'78',env,home,github:()=>REPO,
      store:createWhiteboardStore({env,read_github:()=>REPO,run_process:run}),docs:()=>({state:'unavailable',reason:'docs_pending'} as const),
      run_process:run,ports:{run_rh:async()=>({ok:false,stdout:'',stderr:''}),notice:async()=>({status:'pending',reason:'No worker'} as const)},
      owner_instruction:()=>OWNER,
    };
    const peer=directPmTools(base,'','mail');
    const refused=await peer.call('propose_feature_tree',f.request);
    expect(refused.isError).toBe(true);expect(f.writes).toHaveLength(0);
    const typed=directPmTools(base,'','typed');
    expect((await typed.call('read_feature_tree')).isError).toBe(false);
    f.losePr();
    const lost=await typed.call('propose_feature_tree',f.request);
    expect(lost.isError).toBe(true);expect(lost.text).toContain('unknown');
    expect(readPmToolEffects(id,typed.attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(f.writes).toHaveLength(4);
    expect((await typed.call('propose_feature_tree',f.request)).text).toContain('reconcile_required');
    expect(f.writes).toHaveLength(4);
    const later=directPmTools(base,'','typed');
    expect(JSON.parse((await later.call('propose_feature_tree',f.request)).text)).toMatchObject({proposed:true,changed:false,pr_url:'https://github.com/'+REPO+'/pull/42'});
    expect(f.writes).toHaveLength(4);
    expect(readPmToolEffects(id,typed.attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(readPmToolEffects(id,later.attempt,env)).toEqual({kind:'none'});
    f=fixture();
    const successful=directPmTools(base,'','typed');
    expect(JSON.parse((await successful.call('propose_feature_tree',f.request)).text)).toMatchObject({proposed:true,changed:true});
    expect(readPmToolEffects(id,successful.attempt,env)).toEqual({kind:'resolved',references:['https://github.com/'+REPO+'/pull/42']});
    expect(JSON.parse((await successful.call('propose_feature_tree',f.request)).text)).toMatchObject({proposed:true,changed:false,reconciled:true});
    expect(f.writes).toHaveLength(4);
  } finally {rmSync(home,{recursive:true,force:true});}
});

// GitHub transport is simulated here, but each object, commit, ref, diff and
// ancestry response comes from the isolated real Git repository. Only the
// explicit fixture landing action can advance its canonical main.
test('typed PM delivers a Greenfield outcome, links executed evidence, replaces the old path and verifies a Brownfield fix', async()=>{
  const home=mkdtempSync(join(tmpdir(),'pm-feature-journey-'));
  const repo=join(home,'project'); mkdirSync(repo); mkdirSync(join(repo,'docs'));
  const env={...process.env,HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(home,'gitconfig')};
  const git=(args:string[],input?:string,override:NodeJS.ProcessEnv={})=>{
    const result=spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',...args],{cwd:repo,env:{...env,...override},input,encoding:'utf8'});
    if(result.status!==0)throw Error('fixture Git: '+args.join(' ')+': '+result.stderr);
    return result.stdout;
  };
  const sha=(ref='refs/heads/main')=>git(['rev-parse',ref]).trim();
  const file=(commit:string,path=PATH)=>git(['show',commit+':'+path]);
  const prs=new Map<string,{url:string;head:string;head_ref:string;head_repo:string;base_ref:string;base_repo:string}>();
  let owner=OWNER;
  const writes:string[]=[];
  try {
    git(['init','--initial-branch=main']);
    writeFileSync(join(repo,PATH),ORIGINAL);git(['add',PATH]);git(['commit','-m','Initial canonical tree']);
    activateFreshAuditFixture(env);
    const get=async (parts:readonly string[])=>{
      const route=parts[0]!.replace('repos/'+REPO,'');
      if(route==='')return {id:78,full_name:REPO,default_branch:'main'};
      if(route.startsWith('/git/matching-refs/heads/')){
        const ref='refs/heads/'+decodeURIComponent(route.slice('/git/matching-refs/heads/'.length));
        const listed=git(['for-each-ref','--format=%(refname) %(objectname)',ref]).trim();
        return listed?listed.split('\n').map(line=>{const [ref,sha]=line.split(' ');return {ref,sha};}):[];
      }
      if(route.startsWith('/git/ref/heads/')){
        const ref='refs/heads/'+decodeURIComponent(route.slice('/git/ref/heads/'.length));
        return {ref,sha:sha(ref)};
      }
      if(route.startsWith('/git/commits/')){
        const commit=route.split('/').at(-1)!;
        return {sha:sha(commit),tree:sha(commit+'^{tree}'),parents:git(['show','-s','--format=%P',commit]).trim().split(' ').filter(Boolean)};
      }
      if(route.startsWith('/git/trees/')){
        const tree=route.split('/').at(-1)!;
        return {truncated:false,tree:git(['ls-tree',tree]).trimEnd().split('\n').filter(Boolean).map(line=>{
          const [meta,path]=line.split('\t');const [mode,type,sha]=meta!.split(' ');return {path,mode,type,sha};
        })};
      }
      if(route.startsWith('/contents/'+PATH+'?ref=')){
        const commit=route.split('?ref=')[1]!,text=file(commit);
        return {path:PATH,type:'file',encoding:'base64',sha:sha(commit+':'+PATH),content:Buffer.from(text).toString('base64'),size:Buffer.byteLength(text)};
      }
      if(route.startsWith('/compare/')){
        const [left,right]=route.slice('/compare/'.length).split('...');
        try {
          const merge_base=git(['merge-base',left!,right!]).trim();
          return {status:left===right?'identical':merge_base===left?'ahead':'diverged',merge_base,files:git(['diff','--name-only',left!,right!]).trim().split('\n').filter(Boolean)};
        } catch{return null;}
      }
      if(route.startsWith('/pulls?')){
        const branch=new URLSearchParams(route.split('?')[1]).get('head')?.slice(REPO.split('/')[0]!.length+1);
        return branch&&prs.has(branch)?[prs.get(branch)]:[];
      }
      throw Error('Unexpected fixture read '+route);
    };
    const post=async (route:string,body:Readonly<Record<string,unknown>>)=>{
      writes.push(route);
      if(route.endsWith('/git/trees')){
        const entries=body.tree as {path:string;content:string}[];
        expect(entries.map(entry=>entry.path)).toEqual([PATH]);
        const index={GIT_INDEX_FILE:join(home,'proposal-index')};
        git(['read-tree',String(body.base_tree)],undefined,index);
        const object=git(['hash-object','-w','--stdin'],entries[0]!.content).trim();
        git(['update-index','--add','--cacheinfo','100644,'+object+','+PATH],undefined,index);
        return {sha:git(['write-tree'],undefined,index).trim()};
      }
      if(route.endsWith('/git/commits'))return {sha:git(['commit-tree',String(body.tree),'-p',String((body.parents as string[])[0]),'-m',String(body.message)]).trim()};
      if(route.endsWith('/git/refs')){git(['update-ref',String(body.ref),String(body.sha),'0'.repeat(40)]);return {ref:body.ref,sha:body.sha};}
      if(route.endsWith('/pulls')){
        expect(body.draft).toBe(true);expect(body.base).toBe('main');
        const branch=String(body.head),head=sha('refs/heads/'+branch),url='https://github.com/'+REPO+'/pull/'+(42+prs.size);
        prs.set(branch,{url,head,head_ref:branch,head_repo:REPO,base_ref:'main',base_repo:REPO});
        return {url,head,base:'main',draft:true};
      }
      throw Error('Unexpected fixture write '+route);
    };
    const run:DevActivityProcessRunner=async (_command,argv)=>{
      const route=argv[3]!;
      const value=argv[2]==='GET' ? await get([route]) : await post(route,JSON.parse(readFileSync(argv[argv.indexOf('--input')+1]!,'utf8')));
      return value===null?{ok:false,code:'timeout'}:{ok:true,stdout:JSON.stringify(value)};
    };
    const id='repo_0123456789abcdef';
    const base={repository_id:id,repository_database_id:'78',env,home,github:()=>REPO,
      store:createWhiteboardStore({env,read_github:()=>REPO,run_process:run}),docs:()=>({state:'unavailable',reason:'docs_pending'} as const),run_process:run,
      ports:{run_rh:async()=>({ok:false,stdout:'',stderr:''}),notice:async()=>({status:'pending',reason:'No worker'} as const)},owner_instruction:()=>owner};
    const turn=()=>directPmTools(base,'','typed');
    const read=async(t:ReturnType<typeof turn>)=>{
      const reply=await t.call('read_feature_tree');expect(reply.isError).toBe(false);
      return JSON.parse(reply.text) as {base_commit:string;source_blob:string;text:string};
    };
    const propose=async(t:ReturnType<typeof turn>,source:Awaited<ReturnType<typeof read>>,yaml:string,mode:'structural'|'owner_direction')=>
      t.call('propose_feature_tree',{base_commit:source.base_commit,source_blob:source.source_blob,yaml,mode,why:'Record the settled outcome or observed evidence.',owner_instruction:owner,prune:[]});
    const node=(yaml:string)=>parseFeatureTree(yaml).needs[0]!.features.find(feature=>feature.id==='export')!;
    const landed=(reply:Awaited<ReturnType<typeof propose>>,old:string)=>{
      expect(reply.isError).toBe(false);
      const receipt=JSON.parse(reply.text) as {commit:string;branch:string;pr_url:string;changed:boolean};
      expect(receipt.changed).toBe(true);expect(sha()).toBe(old);
      expect(sha('refs/heads/'+receipt.branch)).toBe(receipt.commit);
      expect(git(['diff','--name-only',old,receipt.commit]).trim()).toBe(PATH);
      // Simulate explicit external owner landing, not an effect of the PM tool.
      git(['update-ref','refs/heads/main',receipt.commit,old]);
      return receipt.commit;
    };

    owner='The owner settled the new export outcome.';
    const first=turn(),initial=await read(first);
    expect(node(initial.text)).toBeUndefined();
    const greenfield=initial.text+`      - id: export
        name: Export my project
        story: I can save my project summary.
        scenarios:
          - {id: export-file, name: Save, given: A project is open, when: I export, then: A summary file is saved}
`;
    const rejected=await propose(first,initial,greenfield,'structural');
    expect(rejected.isError).toBe(true);expect(writes).toEqual([]);
    const draft=await propose(turn(),initial,greenfield,'owner_direction');
    expect(draft.isError).toBe(false);
    const draftCommit=(JSON.parse(draft.text) as {commit:string}).commit;
    expect(sha()).toBe(initial.base_commit);
    const beforePremature=writes.length;
    const premature=greenfield+`        evidence:
          - {scenario: export-file, revision: ${node(greenfield).behavior_revision}, tree_commit: ${draftCommit}, tested_commit: ${draftCommit}, record_commit: ${draftCommit}, record_path: docs/not-produced.md, kind: automated-test}
`;
    const refusedPremature=await propose(turn(),initial,premature,'owner_direction');
    expect(refusedPremature.isError).toBe(true);
    expect(refusedPremature.text).toContain('feature_tree_history_unavailable');
    expect(writes.length).toBe(beforePremature);
    const definition=landed(draft,initial.base_commit);
    expect(node(file(definition)).evidence).toEqual([]);

    // A miniature synthetic product, executed from committed files. The PM writer
    // may attach actual observed evidence, not a fabricated successful test result.
    const legacyPath='export-legacy.mjs', currentPath='export.mjs';
    const recordPath='docs/export-check.md';
    const output=join(home,'output');mkdirSync(output);
    const runExport=(path:string,text:string,checksum=false)=>{
      rmSync(join(output,'summary.txt'),{force:true});rmSync(join(output,'summary.sha256'),{force:true});
      const execution=spawnSync(process.execPath,[join(repo,path),text,output],{cwd:repo,env,encoding:'utf8'});
      expect(execution.status).toBe(0);
      const summary=readFileSync(join(output,'summary.txt'),'utf8');
      const expected=createHash('sha256').update(summary).digest('hex');
      const actual=checksum?readFileSync(join(output,'summary.sha256'),'utf8'):null;
      expect(summary).toBe(text);
      return {command:path,code:execution.status,summary,checksum:actual,expected:checksum?expected:null};
    };
    const commitFiles=(message:string)=>{git(['add','-A']);git(['commit','-m',message]);return sha();};
    const recordRun=(tested:string,observations:unknown)=>{
      const text=JSON.stringify({scope:'synthetic executed fixture, not real user/model acceptance',tested_commit:tested,observations})+'\n';
      writeFileSync(join(repo,recordPath),text);
      const record=commitFiles('Record executed export evidence');
      expect(file(record,recordPath)).toBe(text);return record;
    };
    git(['reset','--hard',definition]);
    writeFileSync(join(repo,legacyPath),"import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; writeFileSync(join(process.argv[3], 'summary.txt'), process.argv[2]);\n");
    const featureCode=commitFiles('Implement the synthetic export boundary');
    const observedFeature=runExport(legacyPath,'project summary');
    const record=recordRun(featureCode,[observedFeature]),revision=node(file(definition)).behavior_revision;
    owner='Attach the observed verification evidence.';
    const attachTurn=turn(),current=await read(attachTurn);
    expect(current.base_commit).toBe(record);expect(node(current.text).behavior_revision).toBe(revision);
    const refs=`        evidence:
          - {scenario: export-file, revision: ${revision}, tree_commit: ${definition}, tested_commit: ${featureCode}, record_commit: ${record}, record_path: docs/export-check.md, kind: automated-test}
`;
    expect(JSON.parse(file(record,recordPath))).toMatchObject({tested_commit:featureCode,observations:[{code:0,summary:'project summary'}]});
    const attachment=landed(await propose(attachTurn,current,current.text+refs,'structural'),record);
    const observed=await read(turn());
    expect(observed.base_commit).toBe(attachment);expect(node(observed.text).evidence[0]).toMatchObject({revision,tree_commit:definition,record_commit:record});
    expect(featureText(findFeature(withStates(parseFeatureTree(observed.text),new Map(),null),'export')!)).toContain('matching definition');

    owner='The same export feature now saves a summary and checksum.';
    const revised=observed.text.replace('A summary file is saved','A summary and checksum file are saved');
    const newRevision=node(revised).behavior_revision;
    expect(newRevision).not.toBe(revision);
    const before=writes.length;
    const fabricated=revised.replace(revision,newRevision);
    expect((await propose(turn(),observed,fabricated,'owner_direction')).isError).toBe(true);
    expect(writes.length).toBe(before);expect(sha()).toBe(attachment);
    const changed=landed(await propose(turn(),observed,revised,'owner_direction'),attachment);
    const after=await read(turn()),final=node(after.text);
    expect(after.base_commit).toBe(changed);expect(final.id).toBe('export');expect(final.behavior_revision).toBe(newRevision);
    expect(final.evidence[0]?.revision).toBe(revision);
    expect(featureText(findFeature(withStates(parseFeatureTree(after.text),new Map(),null),'export')!)).toContain('historical definition');

    // Owner-approved rebuild: replace the implementation, remove the old entry,
    // verify the new user result and the negative retirement boundary.
    git(['reset','--hard',changed]);rmSync(join(repo,legacyPath));
    const replacement="import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; import {createHash} from 'node:crypto'; const text=process.argv[2]; writeFileSync(join(process.argv[3], 'summary.txt'), text); writeFileSync(join(process.argv[3], 'summary.sha256'), createHash('sha256').update(text.trim()).digest('hex'));\n";
    writeFileSync(join(repo,currentPath),replacement);
    const rewrite=commitFiles('Replace the legacy export path without compatibility');
    const retirement=spawnSync(process.execPath,[join(repo,legacyPath),'project summary',output],{cwd:repo,env,encoding:'utf8'});
    expect(retirement.status).not.toBe(0);
    expect(git(['ls-tree','--name-only','-r',rewrite]).trim().split('\n')).not.toContain(legacyPath);
    const ordinary=runExport(currentPath,'project summary',true);expect(ordinary.checksum).toBe(ordinary.expected);

    // Reproduce the existing checksum edge failure before repair. This is a
    // fix to the same approved behavior, not a new intent or changed scenario.
    const failing=runExport(currentPath,'project summary\n',true);
    expect(failing.checksum).not.toBe(failing.expected);
    writeFileSync(join(repo,currentPath),replacement.replace('text.trim()', 'text'));
    const fixed=commitFiles('Hash the exact saved bytes');
    const fixedEdge=runExport(currentPath,'project summary\n',true);
    expect(fixedEdge.checksum).toBe(fixedEdge.expected);
    const fixedOrdinary=runExport(currentPath,'project summary',true);
    expect(fixedOrdinary).toEqual(ordinary);
    expect(node(file(fixed)).behavior_revision).toBe(newRevision);
    const fixedRecord=recordRun(fixed,{retired_path:legacyPath,retired_exit_code:retirement.status,before_commit:rewrite,before:failing,after:[fixedEdge,fixedOrdinary]});
    owner='Attach the exact current export verification and retirement evidence.';
    const currentTurn=turn(),currentSource=await read(currentTurn);
    const fixedRef=`          - {scenario: export-file, revision: ${newRevision}, tree_commit: ${changed}, tested_commit: ${fixed}, record_commit: ${fixedRecord}, record_path: ${recordPath}, kind: automated-test}\n`;
    const currentEvidence=landed(await propose(currentTurn,currentSource,currentSource.text+fixedRef,'structural'),fixedRecord);
    const verified=await read(turn()),verifiedNode=node(verified.text);
    expect(verified.base_commit).toBe(currentEvidence);expect(verifiedNode.behavior_revision).toBe(newRevision);
    expect(verifiedNode.evidence.map(each=>each.revision)).toEqual([revision,newRevision]);
    expect(featureText(findFeature(withStates(parseFeatureTree(verified.text),new Map(),null),'export')!)).toContain('matching definition');
    expect(git(['ls-tree','--name-only','-r',currentEvidence]).trim().split('\n').sort()).toEqual([recordPath,PATH,currentPath].sort());
    expect(writes).toHaveLength(16);
  } finally {rmSync(home,{recursive:true,force:true});}
});
