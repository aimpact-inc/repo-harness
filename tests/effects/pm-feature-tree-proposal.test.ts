import { createHash } from 'node:crypto';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { directPmTools } from '../helpers/direct-pm-tools';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { expect,test } from 'bun:test';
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
