import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSetupNativeTools } from '../../src/effects/setup/native-tools';
import { decodeSetupNativeTools } from '../../src/core/setup/native-tools';

const fakeSecret='ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123';
const fakePath='/synthetic/private/plugin';
function fixture(){
 const home=mkdtempSync(join(tmpdir(),'setup-native-tools-'));
 mkdirSync(join(home,'.claude','plugins'),{recursive:true});
 mkdirSync(join(home,'.codex'));
 mkdirSync(join(home,'.pi','agent'),{recursive:true});
 mkdirSync(join(home,'.gemini','config'),{recursive:true});
 const claude=join(home,'.claude','plugins','installed_plugins.json');
 const codex=join(home,'.codex','config.toml');
 const pi=join(home,'.pi','agent','mcp.json');
 const agy=join(home,'.gemini','config','mcp_config.json');
 const registry=(plugins:Record<string,unknown>)=>writeFileSync(claude,JSON.stringify({version:2,plugins}));
 return {home,claude,codex,pi,agy,registry,close:()=>rmSync(home,{recursive:true,force:true})};
}

test('strict standard global scope returns only safe installed plugin IDs/SemVer and configured MCP IDs/hostname',()=>{
 const f=fixture();try{
  f.registry({
   'zeta@market':[{scope:'project',version:'7.2.0',projectPath:fakePath}],
   'beta@market':[{scope:'user',version:'1.2.3-beta.1',installPath:fakePath,secret:fakeSecret}],
   'alpha@official':[{scope:'user',version:'commit-sha-non-semver',installPath:fakePath}],
  });
  writeFileSync(f.codex,`[mcp_servers.zeta]
command = "${fakePath}"
args = ["${fakeSecret}"]
[mcp_servers.alpha]
url = "https://docs.example.com/hidden/mcp?key=${fakeSecret}"
http_headers = {Authorization = "${fakeSecret}"}
[mcp_servers.beta]
url = "https://user:${fakeSecret}@private.example.com/path"
enabled = false
`);
  const before=[readFileSync(f.claude,'utf8'),readFileSync(f.codex,'utf8')];
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed).toEqual({
   codex_plugin_declarations:[], antigravity_plugins:null, claude_plugins:[{id:'alpha@official',version:null,configured_enabled:null},{id:'beta@market',version:'1.2.3-beta.1',configured_enabled:null}],
   claude_mcp: null, codex_mcp:[{id:'alpha',hostname:'docs.example.com'},{id:'beta',hostname:null},{id:'zeta',hostname:null}],
   pi_mcp: null, antigravity_mcp: null,
  });
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  expect(JSON.stringify(observed)).not.toContain(fakeSecret);
  expect(JSON.stringify(observed)).not.toContain(fakePath);
  expect(JSON.stringify(observed)).not.toContain('private.example.com');
  expect(JSON.stringify(observed)).not.toContain('/hidden/mcp');
  expect([readFileSync(f.claude,'utf8'),readFileSync(f.codex,'utf8')]).toEqual(before);
 }finally{f.close();}
});

test('Claude installed user plugins join only explicit exact ID user settings; invalid settings remain unknown',()=>{
 const f=fixture();try{
  const settings=join(f.home,'.claude','settings.json');
  f.registry({
   'same@alpha':[{scope:'user',version:'1.2.3',installPath:fakePath}],
   'same@beta':[{scope:'user',version:'2.3.4'}],
   'same@gamma':[{scope:'user',version:'3.4.5'}],
   'project@market':[{scope:'project',version:'4.5.6',projectPath:fakePath}],
  });
  const text=JSON.stringify({enabledPlugins:{'same@alpha':false,'same@beta':true,'project@market':true,'not-installed@market':true},env:{TOKEN:fakeSecret}});
  writeFileSync(settings,text);
  for(const project of ['A','B']){
    const folder=join(f.home,project,'.claude');mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'settings.json'),JSON.stringify({enabledPlugins:{'same@alpha':project==='A','same@beta':project==='B'}}));
  }
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed.claude_plugins).toEqual([
   {id:'same@alpha',version:'1.2.3',configured_enabled:false},
   {id:'same@beta',version:'2.3.4',configured_enabled:true},
   {id:'same@gamma',version:'3.4.5',configured_enabled:null},
  ]);
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  expect(JSON.stringify(observed)).not.toContain(fakeSecret);
  expect(JSON.stringify(observed)).not.toContain(fakePath);
  expect(readFileSync(settings,'utf8')).toBe(text);
  const unknown=observed.claude_plugins!.map(row=>({...row,configured_enabled:null}));
  for(const invalid of ['{}','{"enabledPlugins":{},"enabledPlugins":{}}','{"enabledPlugins":{"same@alpha":"yes"}}',Buffer.alloc(1024*1024+1,32)]){
    writeFileSync(settings,invalid);expect(readSetupNativeTools({HOME:f.home}).claude_plugins).toEqual(unknown);
  }
  rmSync(settings);expect(readSetupNativeTools({HOME:f.home}).claude_plugins).toEqual(unknown);
  if(process.platform!=='win32'){
    const foreign=join(f.home,'foreign-settings.json');writeFileSync(foreign,text);symlinkSync(foreign,settings);
    expect(readSetupNativeTools({HOME:f.home}).claude_plugins).toEqual(unknown);
  }
  expect(readSetupNativeTools({HOME:f.home,CLAUDE_CONFIG_DIR:join(f.home,'A','.claude')}).claude_plugins).toBeNull();
 }finally{f.close();}
});

test('Claude standard user MCP declaration metadata ignores account and local project values',()=>{
 const f=fixture();try{
  const path=join(f.home,'.claude.json');
  const text=JSON.stringify({
    mcpServers:{
      docs:{type:'http',url:`https://claude.example.com/private?token=${fakeSecret}`,headers:{Authorization:fakeSecret}},
      local:{type:'stdio',command:fakePath,args:[fakeSecret],env:{TOKEN:fakeSecret}},
      template:{type:'sse',url:'https://${HOST}/mcp'},
      userinfo:{type:'http',url:`https://user:${fakeSecret}@private.example.com/path`},
    },
    projects:{[fakePath]:{mcpServers:{'other-project':{command:'never'}},personalHistory:fakeSecret}},
    oauthAccount:{emailAddress:'fixture-private@example.invalid',accountUuid:fakeSecret},
  });
  writeFileSync(path,text);f.registry({});writeFileSync(f.codex,'[mcp_servers]\n');
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed.claude_mcp).toEqual([{id:'docs',hostname:'claude.example.com'},{id:'local',hostname:null},{id:'template',hostname:null},{id:'userinfo',hostname:null}]);
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  for(const forbidden of [fakeSecret,fakePath,'other-project','personalHistory','fixture-private@example.invalid','private.example.com','Authorization','/private?','${HOST}']) expect(JSON.stringify(observed)).not.toContain(forbidden);
  expect(readFileSync(path,'utf8')).toBe(text);
  expect(readSetupNativeTools({HOME:f.home,CLAUDE_CONFIG_DIR:f.home}).claude_mcp).toBeNull();
  writeFileSync(path,JSON.stringify({projects:{[fakePath]:{mcpServers:{'other-project':{command:'never'}}}}}));
  expect(readSetupNativeTools({HOME:f.home}).claude_mcp).toEqual([]);
  for(const invalid of ['{"mcpServers":{},"mcpServers":{}}','{"mcpServers":null}','{"mcpServers":{"bad":{"type":"http","command":"never"}}}',JSON.stringify({mcpServers:{[fakeSecret]:{command:'never'}}}),Buffer.alloc(1024*1024+1,32),Buffer.from([0xff,0xfe])]){
    writeFileSync(path,invalid);
    const result=readSetupNativeTools({HOME:f.home});
    expect(result.claude_mcp).toBeNull();expect(result.codex_mcp).toEqual([]);
  }
  rmSync(path);expect(readSetupNativeTools({HOME:f.home}).claude_mcp).toBeNull();
  if(process.platform!=='win32'){
    const foreign=join(f.home,'foreign.json');writeFileSync(foreign,text);symlinkSync(foreign,path);
    expect(readSetupNativeTools({HOME:f.home}).claude_mcp).toBeNull();
  }
 }finally{f.close();}
});

test('Pi standard configured descriptors expose only safe IDs and DNS metadata, never execute or read project configuration',()=>{
 const f=fixture();try{
  const text=JSON.stringify({mcpServers:{zeta:{type:'stdio',command:fakePath,args:[fakeSecret],env:{TOKEN:fakeSecret}},alpha:{type:'streamable-http',url:`https://pi.example.com/private?token=${fakeSecret}`,headers:{Authorization:fakeSecret},enabled:false},beta:{url:`https://user:${fakeSecret}@private.example.com/path`}},auth:{token:fakeSecret}});
  writeFileSync(f.pi,text);mkdirSync(join(f.home,'project','.pi'),{recursive:true});writeFileSync(join(f.home,'project','.pi','mcp.json'),JSON.stringify({mcpServers:{[fakeSecret]:{command:'never'}}}));
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed.pi_mcp).toEqual([{id:'alpha',hostname:'pi.example.com'},{id:'beta',hostname:null},{id:'zeta',hostname:null}]);
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  expect(JSON.stringify(observed)).not.toContain(fakeSecret);expect(JSON.stringify(observed)).not.toContain(fakePath);
  expect(JSON.stringify(observed)).not.toContain('private.example.com');expect(readFileSync(f.pi,'utf8')).toBe(text);
  expect(readSetupNativeTools({HOME:f.home,PI_CODING_AGENT_DIR:''}).pi_mcp).toBeNull();
  writeFileSync(f.pi,'{}');expect(readSetupNativeTools({HOME:f.home}).pi_mcp).toEqual([]);
  for(const invalid of [
    '{"mcpServers":{},"mcpServers":{}}',
    JSON.stringify({mcpServers:{a:{type:'sse',url:'https://example.com'}}}),
    JSON.stringify({mcpServers:{a:{type:'stdio',url:'https://example.com'}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',url:'https://example.com'}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',args:42,enabled:'yes'}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',env:{TOKEN:42}}}}),
    JSON.stringify({mcpServers:{a:{url:'https://example.com',headers:{Authorization:false}}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',timeout:0}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',description:false}}}),
    JSON.stringify({mcpServers:{a:{command:'echo',cwd:42}}}),
    JSON.stringify({mcpServers:{'a-b':{command:'echo'},a_b:{command:'echo'}}}),
    JSON.stringify({mcpServers:{[fakeSecret]:{command:'echo'}}}),
  ]){writeFileSync(f.pi,invalid);expect(readSetupNativeTools({HOME:f.home}).pi_mcp).toBeNull();}
  writeFileSync(f.pi,Buffer.alloc(1024*1024+1,32));expect(readSetupNativeTools({HOME:f.home}).pi_mcp).toBeNull();
 }finally{f.close();}
});

test('Antigravity standard global MCP metadata observes serverUrl/url and stdio without credentials or project/plugin reads',()=>{
 const f=fixture();try{
  const text=JSON.stringify({mcpServers:{alpha:{serverUrl:`https://agy.example.com/private?key=${fakeSecret}`,headers:{Authorization:fakeSecret},disabled:true,timeoutSeconds:-1,oauth:{clientId:'fixture',clientSecret:fakeSecret}},beta:{url:`https://user:${fakeSecret}@private.example.com/path`,timeoutSeconds:0},gamma:{url:'https://alias.example.com/mcp'},zeta:{command:fakePath,args:[fakeSecret],env:{TOKEN:fakeSecret},cwd:fakePath}}});
  writeFileSync(f.agy,text);mkdirSync(join(f.home,'project','.agents'),{recursive:true});writeFileSync(join(f.home,'project','.agents','mcp_config.json'),JSON.stringify({mcpServers:{[fakeSecret]:{command:'never'}}}));
  mkdirSync(join(f.home,'.gemini','config','plugins','fixture'),{recursive:true});writeFileSync(join(f.home,'.gemini','config','plugins','fixture','mcp_config.json'),JSON.stringify({mcpServers:{[fakeSecret]:{command:'never'}}}));
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed.antigravity_mcp).toEqual([{id:'alpha',hostname:'agy.example.com'},{id:'beta',hostname:null},{id:'gamma',hostname:'alias.example.com'},{id:'zeta',hostname:null}]);
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  for(const forbidden of [fakeSecret,fakePath,'private.example.com','/private?','clientSecret','Authorization'])expect(JSON.stringify(observed)).not.toContain(forbidden);
  expect(readFileSync(f.agy,'utf8')).toBe(text);
  writeFileSync(f.agy,'{}');expect(readSetupNativeTools({HOME:f.home}).antigravity_mcp).toEqual([]);
  writeFileSync(f.pi,'{}');
  for(const invalid of ['{"mcpServers":{},"mcpServers":{}}', ...[
   {command:'echo',serverUrl:'https://example.com'}, {serverUrl:'https://example.com',url:'https://example.com'}, {httpUrl:'https://example.com'}, {url:'https://example.com',sseUrl:'https://example.com'}, {serverUrl:42}, {command:'echo',disabled:'yes'}, {command:'echo',timeoutSeconds:1.5}, {command:'echo',args:42}, {command:'echo',env:{TOKEN:42}}, {url:'https://example.com',headers:{Authorization:false}}, {url:'https://example.com',oauth:false}, {command:'echo',cwd:42}, {command:'echo',enabledTools:[42]},
  ].map(descriptor=>JSON.stringify({mcpServers:{a:descriptor}})),JSON.stringify({mcpServers:{[fakeSecret]:{command:'echo'}}})]){
    writeFileSync(f.agy,invalid);const snapshot=readSetupNativeTools({HOME:f.home});expect(snapshot.antigravity_mcp).toBeNull();expect(snapshot.pi_mcp).toEqual([]);
  }
  writeFileSync(f.agy,Buffer.alloc(1024*1024+1,32));expect(readSetupNativeTools({HOME:f.home}).antigravity_mcp).toBeNull();
 }finally{f.close();}
});

test('unsupported overrides and invalid/missing provider files remain independently unknown; valid empty differs',()=>{
 const f=fixture();try{
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
  f.registry({});writeFileSync(f.codex,'[mcp_servers]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:[],claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  expect(readSetupNativeTools({HOME:f.home,CLAUDE_CONFIG_DIR:''})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  expect(readSetupNativeTools({HOME:f.home,CODEX_HOME:'/fake'})).toEqual({codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:[],claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
  expect(readSetupNativeTools({HOME:'relative'})).toEqual({codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
  writeFileSync(f.claude,'{"version":1,"plugins":{}}');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  writeFileSync(f.claude,'{"version":2,"plugins":{},"plugins":{}}');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  f.registry({'a@market':[{scope:'user',version:'1.2.3'},{scope:'user',version:'2.0.0'}]});
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  f.registry({});
  writeFileSync(f.codex,'[mcp_servers.a]\ncommand = ["bad"]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:[],claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
  writeFileSync(f.codex,'[mcp_servers.a]\nurl = "not-a-url"\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:[],claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
 }finally{f.close();}
});

test('unsafe identifiers and oversized or malformed files do not become displayed entries',()=>{
 const f=fixture();try{
  f.registry({[fakeSecret+'@market']:[{scope:'user',version:'1.0.0'}]});
  writeFileSync(f.codex,`[mcp_servers."${fakeSecret}"]\ncommand = "echo"\n`);
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
  writeFileSync(f.claude,Buffer.alloc(1024*1024+1,32));
  writeFileSync(f.codex,Buffer.from([0xff,0xfe]));
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
 }finally{f.close();}
});

test.skipIf(process.platform==='win32')('symbolic links never extend metadata scan to another source',()=>{
 const f=fixture();try{
  const other=join(f.home,'private-config');
  writeFileSync(other,'{"version":2,"plugins":{}}');
  symlinkSync(other,f.claude);symlinkSync(other,f.pi);symlinkSync(other,f.agy);writeFileSync(f.codex,'[mcp_servers]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:[], pi_mcp: null, antigravity_mcp: null});
  const old=join(f.home,'.codex');rmSync(old,{recursive:true});
  const dir=join(f.home,'foreign');mkdirSync(dir);writeFileSync(join(dir,'config.toml'),'[mcp_servers]\n');
  symlinkSync(dir,old,'dir');
  const agyDir=join(f.home,'.gemini','config');rmSync(agyDir,{recursive:true});
  writeFileSync(join(dir,'mcp_config.json'),JSON.stringify({mcpServers:{foreign:{command:'never'}}}));symlinkSync(dir,agyDir,'dir');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:null,claude_mcp: null, codex_mcp:null, pi_mcp: null, antigravity_mcp: null});
 }finally{f.close();}
});

test('decoder rejects any raw URL, path, secret, extra fields, invalid SemVer and duplicate or unsorted entries',()=>{
 const valid={codex_plugin_declarations:null,antigravity_plugins:null,claude_plugins:[{id:'a@market',version:'1.2.3',configured_enabled:null}],claude_mcp: null, codex_mcp:[{id:'docs',hostname:'docs.example.com'}],pi_mcp: null, antigravity_mcp: null};
 expect(decodeSetupNativeTools(valid)).toEqual(valid);
 for(const invalid of [
  {...valid,privatePath:fakePath},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3'}]},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3',configured_enabled:'yes'}]},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3-01',configured_enabled:null}]},
  {...valid,claude_plugins:[{id:'a@market',version:fakeSecret,configured_enabled:null}]},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3',configured_enabled:null,installPath:fakePath}]},
  {...valid,claude_mcp:[{id:'docs',hostname:'https://docs.example.com/mcp'}]},
  {...valid,claude_mcp:[{id:'docs',hostname:null,headers:{Authorization:fakeSecret}}]},
  {...valid,claude_mcp:[{id:'docs',hostname:null},{id:'docs',hostname:null}]},
  {...valid,claude_mcp:[{id:fakeSecret,hostname:null}]},
  {...valid,codex_mcp:[{id:'docs',hostname:'https://docs.example.com/mcp'}]},
  {...valid,codex_mcp:[{id:fakeSecret,hostname:null}]},
  {...valid,codex_mcp:[{id:'docs',hostname:null},{id:'docs',hostname:null}]},
  {...valid,codex_mcp:[{id:'zeta',hostname:null},{id:'alpha',hostname:null}]},
  {...valid,pi_mcp:[{id:'a-b',hostname:null},{id:'a_b',hostname:null}]},
  {...valid,pi_mcp:[{id:'docs',hostname:'https://pi.example.com'}]},
  {...valid,antigravity_mcp:[{id:'docs',hostname:'https://agy.example.com'}]},
  {...valid,antigravity_mcp:[{id:'docs',hostname:null,headers:{Authorization:fakeSecret}}]},
  {...valid,antigravity_mcp:[{id:'docs',hostname:null},{id:'docs',hostname:null}]},
 ]) expect(decodeSetupNativeTools(invalid)).toBeNull();
});

test('Codex plugin declarations and Antigravity manifest observations are bounded source-local facts, not live activation',()=>{
 const f=fixture();try{
  writeFileSync(f.codex,`[plugins."alpha@market"]\nenabled=true\n[plugins."beta@market"]\nenabled=false\n[unrelated]\nsecret="${fakeSecret}"\n`);
  const agyRoot=join(f.home,'.gemini','config','plugins');
  mkdirSync(join(agyRoot,'sample','.antigravity-plugin'),{recursive:true});
  writeFileSync(join(agyRoot,'sample','plugin.json'),JSON.stringify({name:'sample',version:'1.0.0'}));
  writeFileSync(join(agyRoot,'sample','.antigravity-plugin','plugin.json'),JSON.stringify({name:'sample',version:'2.0.0',description:fakeSecret,components:[fakePath]}));
  writeFileSync(join(agyRoot,'sample','mcp_config.json'),JSON.stringify({mcpServers:{[fakeSecret]:{command:fakePath}}}));
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed.codex_plugin_declarations).toEqual([{id:'alpha@market',enabled:true},{id:'beta@market',enabled:false}]);
  expect(observed.antigravity_plugins).toEqual([{id:'sample',version:'2.0.0'}]);
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  expect(JSON.stringify(observed)).not.toContain(fakeSecret);expect(JSON.stringify(observed)).not.toContain(fakePath);
  expect(readSetupNativeTools({HOME:f.home,CODEX_HOME:'custom'}).codex_plugin_declarations).toBeNull();
  writeFileSync(f.codex,'[plugins."alpha@market"]\nenabled="yes"\n');
  expect(readSetupNativeTools({HOME:f.home}).codex_plugin_declarations).toBeNull();
  writeFileSync(f.codex,'[mcp_servers]\n');
  expect(readSetupNativeTools({HOME:f.home}).codex_plugin_declarations).toEqual([]);
  writeFileSync(join(agyRoot,'sample','.antigravity-plugin','plugin.json'),JSON.stringify({name:'other',version:'2.0.0'}));
  expect(readSetupNativeTools({HOME:f.home}).antigravity_plugins).toBeNull();
  rmSync(join(agyRoot,'sample'),{recursive:true});
  expect(readSetupNativeTools({HOME:f.home}).antigravity_plugins).toEqual([]);
  for(const invalid of [
   {...observed,codex_plugin_declarations:[{id:'alpha@market',enabled:true,installed:true}]},
   {...observed,antigravity_plugins:[{id:'sample',version:fakeSecret}]},
   {...observed,antigravity_plugins:[{id:'sample',version:'1.0.0',connected:true}]},
  ])expect(decodeSetupNativeTools(invalid)).toBeNull();
 }finally{f.close();}
});
