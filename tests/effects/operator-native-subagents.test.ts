import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeNativeSubagents, nativeSubagentsProjectPath,NATIVE_SUBAGENTS_GLOBAL_PATH } from '../../src/core/setup/native-subagents';
import { readNativeSubagentDeclarations } from '../../src/effects/setup/native-tools';
import { createNativeSubagentsRead } from '../../src/effects/operator/native-subagents-route';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { registeredReposFixture,writeRegistry } from '../helpers/registered-repos';

const secret='ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123';
const prompt='private raw system instructions';
const descriptor=(root:string,name:string)=>{
  mkdirSync(join(root,'.claude','agents'),{recursive:true});
  mkdirSync(join(root,'.codex','agents'),{recursive:true});
  writeFileSync(join(root,'.claude','agents','different-filename.md'),`---\nname: ${name}\ndescription: "${secret}"\nmodel: sonnet\n---\n${prompt}`);
  writeFileSync(join(root,'.codex','agents','different-filename.toml'),`name = "${name}"\ndescription = "${secret}"\ndeveloper_instructions = "${prompt}"\nmodel = "gpt-6-luna"\n`);
};
function readRoute(env:NodeJS.ProcessEnv,path:string,headOnly=false){
  let status=0,text='';
  const response={writeHead(code:number){status=code;},end(body?:string){text=body??'';}} as unknown as ServerResponse;
  const request={method:headOnly?'HEAD':'GET',url:path} as IncomingMessage;
  expect(createNativeSubagentsRead(env)({request,response,url:new URL(path,'http://127.0.0.1'),headOnly})).toBe(true);
  return {status,text};
}
test('native names, explicit model and scope configuration only; no prompts, arbitrary paths or mutation',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-agents-'));
  try{
    descriptor(root,'reviewer');
    const settings=join(root,'.claude','settings.json'),config=join(root,'.codex','config.toml');
    writeFileSync(settings,JSON.stringify({permissions:{deny:['Agent(reviewer)','Bash(echo hi)']},env:{TOKEN:secret,CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS:'1'}}));
    writeFileSync(config,`[agents]\nenabled=false\nmax_concurrent_threads_per_session=4\nmax_threads=6\ndefault_subagent_model="gpt-6-luna"\ndefault_subagent_reasoning_effort="high"\n[agents.legacy]\nconfig_file="/outside/${prompt}"\ndescription="${secret}"\n`);
    const bytes=[readFileSync(settings,'utf8'),readFileSync(config,'utf8')];
    const actual=readNativeSubagentDeclarations({HOME:root});
    expect(actual).toEqual({
      claude:[{id:'reviewer',model:'sonnet',source:'agent_file',description_configured:true,configured_state:'disabled'}],
      codex:[{id:'legacy',model:null,source:'config_declaration',description_configured:true,configured_state:'disabled'},{id:'reviewer',model:'gpt-6-luna',source:'agent_file',description_configured:true,configured_state:'disabled'}],
      parameters:{claude:{agent_tool_denied:false,deny_sources:[],agent_teams_enabled:true,agent_teams_source:'settings.json'},codex:{enabled:false,max_concurrent_threads_per_session:4,max_threads:6,default_subagent_model:'gpt-6-luna',default_subagent_reasoning_effort:'high'}},
    });
    const route=readRoute({HOME:root},NATIVE_SUBAGENTS_GLOBAL_PATH);
    expect(route.status).toBe(200);
    expect(decodeNativeSubagents(JSON.parse(route.text))).toEqual({protocol:1,kind:'native_subagents',scope:'global',repository_id:null,...actual});
    for(const hidden of [secret,prompt,root,'/outside/','permissions','developer_instructions'])expect(route.text).not.toContain(hidden);
    expect([readFileSync(settings,'utf8'),readFileSync(config,'utf8')]).toEqual(bytes);
    writeFileSync(settings,'{}');writeFileSync(config,'[agents]\nenabled=true\n');
    expect(readNativeSubagentDeclarations({HOME:root})).toEqual({
      claude:[{id:'reviewer',model:'sonnet',source:'agent_file',description_configured:true,configured_state:'unknown'}],
      codex:[{id:'reviewer',model:'gpt-6-luna',source:'agent_file',description_configured:true,configured_state:'enabled'}],
      parameters:{claude:{agent_tool_denied:false,deny_sources:[],agent_teams_enabled:null,agent_teams_source:null},codex:{enabled:true,max_concurrent_threads_per_session:null,max_threads:null,default_subagent_model:null,default_subagent_reasoning_effort:null}},
    });
    writeFileSync(config,'[agents]\nmax_threads=2\n');
    expect(readNativeSubagentDeclarations({HOME:root}).codex?.[0]?.configured_state).toBe('unknown');
    expect(readNativeSubagentDeclarations({HOME:root,CODEX_HOME:root,CLAUDE_CONFIG_DIR:root})).toEqual({claude:null,codex:null,parameters:{claude:null,codex:null}});
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('selected registered project is isolated, no arbitrary read, HEAD or malformed registry',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-agents-project-'));
  try{
    const f=registeredReposFixture(root), a=join(root,'a'),b=join(root,'b'),c=join(root,'unregistered');
    descriptor(a,'alpha');descriptor(b,'beta');descriptor(c,'unregistered');
    writeRegistry(f,[a,b]);
    writeFileSync(join(a,'.claude','settings.local.json'),JSON.stringify({permissions:{deny:['Agent']}}));
    const ap=nativeSubagentsProjectPath(repoHarnessRepoIdFor(a)),bp=nativeSubagentsProjectPath(repoHarnessRepoIdFor(b));
    const ar=readRoute(f.env,ap),br=readRoute(f.env,bp);
    expect(ar.status).toBe(200);expect(br.status).toBe(200);
    expect(decodeNativeSubagents(JSON.parse(ar.text))).toMatchObject({scope:'project',repository_id:repoHarnessRepoIdFor(a),claude:[{id:'alpha',configured_state:'disabled'}],codex:[{id:'alpha',configured_state:'unknown'}]});
    expect(decodeNativeSubagents(JSON.parse(br.text))).toMatchObject({scope:'project',repository_id:repoHarnessRepoIdFor(b),claude:[{id:'beta',configured_state:'unknown'}]});
    expect(decodeNativeSubagents(JSON.parse(ar.text)).parameters.claude).toEqual({agent_tool_denied:true,deny_sources:['settings.local.json'],agent_teams_enabled:null,agent_teams_source:null});
    expect(ar.text).not.toContain('beta');expect(ar.text).not.toContain('unregistered');
    expect(readRoute(f.env,nativeSubagentsProjectPath(repoHarnessRepoIdFor(c))).status).toBe(404);
    expect(readRoute(f.env,ap+'?path=other').status).toBe(400);
    expect(readRoute(f.env,ap,true)).toEqual({status:200,text:''});
    writeFileSync(f.registry,'{');expect(readRoute(f.env,ap).status).toBe(503);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('missing folders are empty, malformed or duplicate definitions unknown independently, and unsafe model not exposed',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-agents-empty-'));
  try{
    expect(readNativeSubagentDeclarations({HOME:root})).toEqual({claude:[],codex:[],parameters:{claude:null,codex:null}});
    descriptor(root,'valid');
    const file=join(root,'.claude','agents','different-filename.md');
    writeFileSync(file,`---\nname: valid\ndescription: ok\nmodel: ${secret}\n---\n${prompt}`);
    expect(readNativeSubagentDeclarations({HOME:root}).claude?.[0]?.model).toBeNull();
    writeFileSync(join(root,'.claude','agents','duplicate.md'),readFileSync(file));
    expect(readNativeSubagentDeclarations({HOME:root}).claude).toBeNull();
    expect(readNativeSubagentDeclarations({HOME:root}).codex?.length).toBe(1);
    rmSync(join(root,'.claude','agents','duplicate.md'));
    writeFileSync(file,'---\nname: one\nname: two\n---\n');
    expect(readNativeSubagentDeclarations({HOME:root}).claude).toBeNull();
    expect(()=>decodeNativeSubagents({protocol:1,kind:'native_subagents',scope:'global',repository_id:null,claude:[{id:'one',source:'agent_file',model:secret,description_configured:true,configured_state:'enabled'}],codex:null,parameters:{claude:null,codex:null}})).toThrow();
  }finally{rmSync(root,{recursive:true,force:true});}
});
test.skipIf(process.platform==='win32')('links and their foreign data are not traversed',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-agents-link-'));
  try{
    const repo=join(root,'repo'),outside=join(root,'other');
    descriptor(outside,'foreign');mkdirSync(repo);
    symlinkSync(join(outside,'.claude'),join(repo,'.claude'),'dir');
    mkdirSync(join(repo,'.codex','agents'),{recursive:true});
    symlinkSync(join(outside,'.codex','agents','different-filename.toml'),join(repo,'.codex','agents','link.toml'));
    expect(readNativeSubagentDeclarations({},repo)).toEqual({claude:null,codex:null,parameters:{claude:null,codex:null}});
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Codex config absent is optional, but an unobserved config makes the full inventory unknown',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-codex-config-'));
  try{
    const dir=join(root,'.codex'),config=join(dir,'config.toml');
    mkdirSync(dir);
    expect(readNativeSubagentDeclarations({HOME:root}).codex).toEqual([]);
    for(const invalid of ['[agents', 'agents = "invalid"']){
      writeFileSync(config,invalid);
      expect(readNativeSubagentDeclarations({HOME:root}).codex).toBeNull();
    }
    rmSync(config);
    mkdirSync(config); // existing metadata path is not a readable file
    expect(readNativeSubagentDeclarations({HOME:root}).codex).toBeNull();
    rmSync(config,{recursive:true});
    descriptor(root,'known-file');
    expect(readNativeSubagentDeclarations({HOME:root}).codex?.map(row=>row.id)).toEqual(['known-file']);
    writeFileSync(config,'[agents');
    const actual=readNativeSubagentDeclarations({HOME:root});
    expect(actual.codex).toBeNull();
    expect(actual.parameters.codex).toBeNull();
    expect(actual.claude?.map(row=>row.id)).toEqual(['known-file']);
    expect(decodeNativeSubagents(JSON.parse(readRoute({HOME:root},NATIVE_SUBAGENTS_GLOBAL_PATH).text)).codex).toBeNull();
    writeFileSync(config,'[features]\nexample = true\n');
    expect(readNativeSubagentDeclarations({HOME:root}).codex?.map(row=>row.id)).toEqual(['known-file']);
    if(process.platform!=='win32'){
      rmSync(config);
      symlinkSync(join(root,'nonexistent.toml'),config);
      expect(readNativeSubagentDeclarations({HOME:root}).codex).toBeNull();
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
